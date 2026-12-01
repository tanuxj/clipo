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
from app.transcription.provider import TranscriptionProvider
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


async def upload_file(url: str, path: Path, content_type: str, attempts: int = 3) -> int:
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
    raise JobError("UPLOAD_FAILED", f"Saving the extracted audio failed ({scrub(last, 80)}). Retrying.", True)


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


HANDLERS: dict[str, Handler] = {"metadata": handle_metadata, "audio": handle_audio, "transcription": handle_transcription}
