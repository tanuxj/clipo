"""Stage implementations. Each takes the input the API prepared and returns the result to report."""

import asyncio
from dataclasses import dataclass, field
from pathlib import Path
from typing import Awaitable, Callable, Optional

import httpx
import structlog

from app.core.config import Settings
from app.media import audio as audio_media
from app.media.errors import JobCancelled, JobError, scrub
from app.media.probe import probe_media
from app.media import render as render_media
from app.media import scenes as scene_media
from app.llm.highlights import build_user_prompt, parse_moments, SYSTEM_PROMPT as HIGHLIGHT_SYSTEM_PROMPT
from app.llm.provider import AnswerRejected, LLMProvider
from app.transcription.provider import TranscriptionProvider
from app.vision.provider import AnalysisRejected, VisionProvider
from app.workers.client import ApiError

log = structlog.get_logger()


@dataclass
class JobContext:
    """What a handler may use. `report` is throttled by the runner; `cancelled` flips when the API says stop."""

    settings: Settings
    workdir: Path
    report: Callable[[float], Awaitable[None]]
    cancelled: asyncio.Event = field(default_factory=asyncio.Event)
    # Set by the runner for the transcription stage: the speech provider, and a function that saves one chunk.
    transcriber: Optional[TranscriptionProvider] = None
    submit_chunk: Optional[Callable[[int, dict], Awaitable[None]]] = None
    # Scene stage: ask for upload URLs once the frame count is known. Visual stage: the model, and a function that saves one analysis.
    frame_urls: Optional[Callable[[int], Awaitable[list[dict]]]] = None
    vision: Optional[VisionProvider] = None
    submit_analysis: Optional[Callable[[str, dict], Awaitable[None]]] = None
    # Highlight stage: the language model, and a function that saves one transcript window's proposals.
    llm: Optional[LLMProvider] = None
    submit_window: Optional[Callable[[int, dict], Awaitable[None]]] = None

    def check_cancelled(self) -> None:
        if self.cancelled.is_set():
            raise JobCancelled()


Handler = Callable[[JobContext, dict], Awaitable[dict]]


async def handle_metadata(ctx: JobContext, payload: dict) -> dict:
    """Stage 2: inspect the original straight from storage. No download: ffprobe reads only what it needs."""
    result = await probe_media(
        ctx.settings.ffprobe_path,
        payload["inputUrl"],
        ctx.settings.probe_timeout_seconds,
        expected_size=payload.get("expectedSizeBytes"),
    )
    ctx.check_cancelled()
    return result


async def upload_file(url: str, path: Path, content_type: str, attempts: int = 3, what: str = "the extracted audio") -> int:
    """PUTs a finished chunk. Chunks are bounded by AUDIO_CHUNK_SECONDS, so holding one in memory is fine
    and gives S3 the Content-Length it requires (a streamed body would be sent chunked and refused)."""
    body = path.read_bytes()
    last = ""
    async with httpx.AsyncClient(timeout=httpx.Timeout(120.0, connect=10.0)) as http:
        for attempt in range(attempts):
            try:
                res = await http.put(url, content=body, headers={"Content-Type": content_type})
                if res.status_code < 300:
                    return len(body)
                last = f"HTTP {res.status_code}"
                if 400 <= res.status_code < 500 and res.status_code != 429:
                    break  # an expired or wrong URL will not fix itself; the job retry gets a fresh one
            except httpx.HTTPError as exc:
                last = type(exc).__name__
            await asyncio.sleep(min(0.5 * 2**attempt, 4.0))
    raise JobError("UPLOAD_FAILED", f"Saving {what} failed ({scrub(last, 80)}). Retrying.", True)


async def handle_audio(ctx: JobContext, payload: dict) -> dict:
    """Stage 3: cut the audio into the API's chunk plan, verify each chunk, upload it."""
    chunks = payload["chunks"]
    total = sum(c["durationSeconds"] for c in chunks) or 1.0
    done = 0.0
    results: list[dict] = []

    for chunk in chunks:
        ctx.check_cancelled()
        out = ctx.workdir / f"chunk-{chunk['index']:04d}.flac"
        base = done

        async def on_progress(fraction: float, _base: float = base, _dur: float = chunk["durationSeconds"]) -> None:
            await ctx.report((_base + fraction * _dur) / total * 95)  # the last 5% is verifying and uploading

        await audio_media.extract_chunk(
            ffmpeg=ctx.settings.ffmpeg_path,
            source=payload["inputUrl"],
            out_path=out,
            start=chunk["startSeconds"],
            duration=chunk["durationSeconds"],
            timeout_factor=ctx.settings.ffmpeg_timeout_factor,
            on_progress=on_progress,
            is_cancelled=ctx.cancelled.is_set,
        )
        await audio_media.verify_chunk(ctx.settings.ffprobe_path, out, chunk["durationSeconds"], ctx.settings.probe_timeout_seconds)
        ctx.check_cancelled()
        size = await upload_file(chunk["uploadUrl"], out, payload.get("uploadContentType", "audio/flac"))
        out.unlink(missing_ok=True)  # free disk before the next chunk
        results.append({"index": chunk["index"], "sizeBytes": size})
        done += chunk["durationSeconds"]
        await ctx.report(done / total * 95)

    return {
        "format": payload.get("format", audio_media.FORMAT),
        "sampleRate": payload.get("sampleRate", audio_media.SAMPLE_RATE),
        "channels": payload.get("channels", audio_media.CHANNELS),
        "chunks": results,
    }


async def download_file(url: str, path: Path, attempts: int = 3) -> int:
    """Streams a signed URL to disk. Chunks are bounded (AUDIO_CHUNK_SECONDS), so this is small."""
    last = ""
    async with httpx.AsyncClient(timeout=httpx.Timeout(300.0, connect=10.0)) as http:
        for attempt in range(attempts):
            try:
                async with http.stream("GET", url) as res:
                    if res.status_code == 200:
                        size = 0
                        with path.open("wb") as out:
                            async for part in res.aiter_bytes(1 << 20):
                                out.write(part)
                                size += len(part)
                        if size > 0:
                            return size
                        last = "empty file"
                    else:
                        last = f"HTTP {res.status_code}"
                        if 400 <= res.status_code < 500 and res.status_code != 429:
                            break  # an expired URL will not fix itself; the job retry gets a fresh one
            except httpx.HTTPError as exc:
                last = type(exc).__name__
            await asyncio.sleep(min(0.5 * 2**attempt, 4.0))
    raise JobError("DOWNLOAD_FAILED", f"Reading the extracted audio failed ({scrub(last, 80)}). Retrying.", True)


def _word_payload(w) -> dict:
    out = {"t": w.text, "s": round(w.start, 3), "e": round(w.end, 3), "c": w.confidence}
    if w.is_event:
        out["k"] = "e"
    if w.speaker:
        out["sp"] = w.speaker
    return out


async def handle_transcription(ctx: JobContext, payload: dict) -> dict:
    """Stage 4: send each audio chunk to the speech provider and save its words straight away.

    Chunks the API already has (an earlier attempt of this job) are skipped: the provider bills per audio minute.
    Times stay relative to each chunk; the API applies the exact chunk offsets when it merges.
    """
    if ctx.transcriber is None or ctx.submit_chunk is None:
        raise JobError("WORKER_MISCONFIGURED", "The transcription worker has no speech provider configured.", False)
    chunks = payload["chunks"]
    total = sum(c["durationSeconds"] for c in chunks) or 1.0
    finished = 0.0

    for chunk in chunks:
        if chunk.get("done"):
            finished += chunk["durationSeconds"]
            await ctx.report(finished / total * 95)
            continue
        ctx.check_cancelled()
        path = ctx.workdir / f"chunk-{chunk['index']:04d}.flac"
        await download_file(chunk["downloadUrl"], path)
        ctx.check_cancelled()
        result = await ctx.transcriber.transcribe(path, chunk["durationSeconds"])
        ctx.check_cancelled()  # do not save work for a job nobody wants any more
        try:
            await ctx.submit_chunk(
                chunk["index"],
                {
                    "provider": result.provider,
                    "model": result.model,
                    "languageCode": result.language,
                    "languageProbability": result.language_probability,
                    "audioDurationSeconds": chunk["durationSeconds"],
                    "words": [_word_payload(w) for w in result.words],
                },
            )
        except ApiError as err:
            if err.status == 422:
                raise JobError("TRANSCRIPT_REJECTED", "The transcript for part of this video was not usable. Retrying.", True) from err
            raise
        path.unlink(missing_ok=True)
        finished += chunk["durationSeconds"]
        await ctx.report(finished / total * 95)

    return {}


async def handle_scenes(ctx: JobContext, payload: dict) -> dict:
    """Stage 5: find scene cuts, keep a few representative frames, measure them, and store them.

    payload: inputUrl, durationSeconds and the detection parameters chosen by the API (threshold, minSceneSeconds, maxFrames,
    sampleEverySeconds, frameMaxWidth). Progress: proxy 0-55, detection 55-65, frames 65-90, upload 90-99.
    """
    if ctx.frame_urls is None:
        raise JobError("WORKER_MISCONFIGURED", "The scene worker cannot request frame upload URLs.", False)
    s = ctx.settings
    source, duration = payload["inputUrl"], float(payload["durationSeconds"])

    proxy = ctx.workdir / "proxy.mp4"

    async def proxy_progress(fraction: float) -> None:
        await ctx.report(fraction * 55)

    await scene_media.build_proxy(
        ffmpeg=s.ffmpeg_path,
        source=source,
        out_path=proxy,
        duration=duration,
        timeout_factor=s.scenes_timeout_factor,
        on_progress=proxy_progress,
        is_cancelled=ctx.cancelled.is_set,
    )
    ctx.check_cancelled()
    raw = await scene_media.detect_scenes_async(proxy, float(payload["threshold"]), float(payload["minSceneSeconds"]))
    proxy.unlink(missing_ok=True)  # free disk before the frame work
    ctx.check_cancelled()
    scenes = scene_media.normalize_scenes(raw, duration)
    planned = scene_media.plan_frames(scenes, int(payload["maxFrames"]), float(payload["sampleEverySeconds"]))
    await ctx.report(65)

    frames: list[dict] = []
    for n, plan in enumerate(planned):
        ctx.check_cancelled()
        path = ctx.workdir / f"frame-{n:04d}.jpg"
        await scene_media.extract_frame(
            ffmpeg=s.ffmpeg_path,
            source=source,
            timestamp=min(plan.timestamp, max(0.0, duration - 0.05)),
            out_path=path,
            max_width=int(payload["frameMaxWidth"]),
            is_cancelled=ctx.cancelled.is_set,
        )
        measured = await scene_media.analyze_frame_async(path)
        frames.append(
            {
                "index": n,
                "sceneIndex": plan.scene_index,
                "kind": plan.kind,
                "timestamp": plan.timestamp,
                "sizeBytes": path.stat().st_size,
                **measured,
            }
        )
        await ctx.report(65 + 25 * (n + 1) / max(1, len(planned)))

    urls = {u["index"]: u["uploadUrl"] for u in await ctx.frame_urls(len(frames))}
    for n, frame in enumerate(frames):
        ctx.check_cancelled()
        path = ctx.workdir / f"frame-{n:04d}.jpg"
        await upload_file(urls[frame["index"]], path, "image/jpeg")
        path.unlink(missing_ok=True)
        await ctx.report(90 + 9 * (n + 1) / max(1, len(frames)))

    return {"scenes": [{"start": a, "end": b} for a, b in scenes], "frames": frames}


async def handle_visual(ctx: JobContext, payload: dict) -> dict:
    """Stage 6: ask a vision model about each selected frame and save every answer at once.

    Frames already done (analysed or failed in an earlier attempt) are skipped without even downloading them. A model answer
    that is unusable for ONE frame is recorded for that frame and does not fail the job; a problem with the service itself
    (account, rate limits, outage) does, and is retried.
    """
    if ctx.vision is None or ctx.submit_analysis is None:
        raise JobError("WORKER_MISCONFIGURED", "The visual worker has no vision provider configured.", False)
    frames = payload["frames"]
    todo = [f for f in frames if not f.get("done")]
    total = max(1, len(frames))
    finished = len(frames) - len(todo)
    await ctx.report(finished / total * 95)

    for frame in todo:
        ctx.check_cancelled()
        path = ctx.workdir / f"frame-{frame['index']:04d}.jpg"
        await download_file(frame["downloadUrl"], path)
        ctx.check_cancelled()
        try:
            result = await ctx.vision.analyze(path)
            body = {"provider": ctx.vision.name, "model": ctx.vision.model, "analysis": result.to_api()}
        except AnalysisRejected as rejected:
            body = {"provider": ctx.vision.name, "model": ctx.vision.model, "analysis": None, "error": rejected.reason[:300]}
        ctx.check_cancelled()  # do not save work for a job nobody wants any more
        try:
            await ctx.submit_analysis(frame["id"], body)
        except ApiError as err:
            if err.status == 422:
                # Our own validation disagrees with the model's output: record that frame as failed rather than looping.
                await ctx.submit_analysis(frame["id"], {**body, "analysis": None, "error": "The analysis did not pass validation."})
            else:
                raise
        path.unlink(missing_ok=True)
        finished += 1
        await ctx.report(finished / total * 95)

    return {}


RETRY_NOTE = (
    "Your previous reply could not be used. Reply again with ONLY the JSON object described, "
    'in the form {"moments": [...]}, with no other text.'
)


async def handle_highlights(ctx: JobContext, payload: dict) -> dict:
    """Stage 7: ask a language model for moments in each window of the transcript and save every answer at once.

    Windows already answered in an earlier attempt are skipped (nothing is sent, nothing is paid). A reply that is unusable for ONE
    window is asked for once more, then recorded for that window and does not fail the job; a problem with the service itself
    (account, rate limits, outage) does, and is retried. The model returns segment numbers; the API makes them times.
    """
    if ctx.llm is None or ctx.submit_window is None:
        raise JobError("WORKER_MISCONFIGURED", "The highlights worker has no language model configured.", False)
    windows = payload["windows"]
    todo = [w for w in windows if not w.get("done")]
    total = max(1, len(windows))
    finished = len(windows) - len(todo)
    await ctx.report(finished / total * 95)

    for window in todo:
        ctx.check_cancelled()
        proposals: list[dict] = []
        error: Optional[str] = None
        for attempt in range(2):
            prompt = build_user_prompt(
                window,
                min_seconds=payload["minSeconds"],
                max_seconds=payload["maxSeconds"],
                max_moments=min(int(payload.get("maxClips", 10)), 8),
                retry_note=RETRY_NOTE if attempt else "",
            )
            try:
                proposals = parse_moments(await ctx.llm.complete_json(HIGHLIGHT_SYSTEM_PROMPT, prompt))
                error = None
                break
            except AnswerRejected as rejected:
                error = rejected.reason[:300]
            ctx.check_cancelled()
        body = {"provider": ctx.llm.name, "model": ctx.llm.model, "proposals": [] if error else proposals}
        if error:
            body["error"] = error
        ctx.check_cancelled()  # do not save work for a job nobody wants any more
        try:
            await ctx.submit_window(window["index"], body)
        except ApiError as err:
            if err.status == 422:
                # Our own validation disagrees with the answer (for instance it is far too large): record the window as failed.
                await ctx.submit_window(window["index"], {**body, "proposals": [], "error": "The answer did not pass validation."})
            else:
                raise
        finished += 1
        await ctx.report(finished / total * 95)

    return {}


async def handle_render(ctx: JobContext, payload: dict) -> dict:
    """Stages 10-12: cut, reframe, caption and encode one clip; read it back; upload it. The API verifies it again."""
    width, height = int(payload["width"]), int(payload["height"])
    duration = float(payload["durationSeconds"])
    mode = str(payload.get("mode", "fill"))
    center_x = min(1.0, max(0.0, float(payload.get("centerX", 0.5))))
    if mode not in render_media.MODES or not (16 <= width <= 4096 and 16 <= height <= 4096) or not (0.1 <= duration <= 600):
        raise JobError("BAD_RENDER_REQUEST", "The render request was not valid.", False)

    async def on_progress(fraction: float) -> None:
        await ctx.report(fraction * 90)  # the last 10% is checking and uploading

    out = await render_media.render_clip(
        ffmpeg=ctx.settings.ffmpeg_path,
        source=payload["inputUrl"],
        workdir=ctx.workdir,
        out_name="clip.mp4",
        start=float(payload["startSeconds"]),
        duration=duration,
        width=width,
        height=height,
        mode=mode,
        center_x=center_x,
        subtitles=payload.get("subtitles") or None,
        timeout_factor=ctx.settings.render_timeout_factor,
        on_progress=on_progress,
        is_cancelled=ctx.cancelled.is_set,
    )
    ctx.check_cancelled()
    result = await render_media.verify_render(
        ctx.settings.ffprobe_path, out, width=width, height=height, duration=duration, timeout=ctx.settings.probe_timeout_seconds
    )
    await ctx.report(93)
    ctx.check_cancelled()
    # Clips are capped (a few minutes), so holding the file in memory for the upload is fine and gives S3 its Content-Length.
    size = await upload_file(payload["uploadUrl"], out, payload.get("uploadContentType", "video/mp4"), what="the rendered clip")
    if size != result["sizeBytes"]:
        raise JobError("UPLOAD_FAILED", "The uploaded clip was not the size that was rendered. Retrying.", True)
    return result


HANDLERS: dict[str, Handler] = {
    "metadata": handle_metadata,
    "audio": handle_audio,
    "transcription": handle_transcription,
    "scenes": handle_scenes,
    "visual-analysis": handle_visual,
    "highlights": handle_highlights,
    "rendering": handle_render,
}
