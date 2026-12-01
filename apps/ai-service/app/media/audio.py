"""Audio extraction (spec section 7, stage 3).

Every chunk is decoded and re-encoded from its exact start time, so a chunk's offset is the true offset of
its first sample in the original. Later stages add that offset to chunk-relative timestamps to merge them.
"""

import asyncio
import contextlib
from pathlib import Path
from typing import Awaitable, Callable, Optional

from app.media.errors import JobCancelled, JobError, scrub
from app.media.probe import run_ffprobe

SAMPLE_RATE = 16_000  # what speech-to-text providers want
CHANNELS = 1
FORMAT = "flac"  # lossless, about half the size of WAV

ProgressFn = Callable[[float], Awaitable[None]]
CancelledFn = Callable[[], bool]


def build_ffmpeg_args(ffmpeg: str, source: str, out_path: str, start: float, duration: float) -> list[str]:
    """argv for one chunk. Seeking before -i keeps long inputs fast; re-encoding keeps it sample-accurate."""
    return [
        ffmpeg,
        "-hide_banner",
        "-loglevel", "error",
        "-nostdin",
        "-y",
        "-ss", f"{start:.3f}",
        "-t", f"{duration:.3f}",
        "-i", source,
        "-vn",
        "-map", "0:a:0",
        "-ac", str(CHANNELS),
        "-ar", str(SAMPLE_RATE),
        "-c:a", FORMAT,
        "-progress", "pipe:1",
        out_path,
    ]


def parse_progress_line(line: str) -> Optional[float]:
    """Seconds of output produced so far, from an `-progress` line, or None for any other line."""
    key, _, value = line.strip().partition("=")
    if key in ("out_time_us", "out_time_ms"):  # both are microseconds in practice (ffmpeg's ms key is a long-standing misnomer)
        try:
            micro = int(value)
        except ValueError:
            return None
        return max(0.0, micro / 1_000_000)
    return None


def classify_ffmpeg_failure(stderr: str) -> JobError:
    text = stderr.lower()
    if any(m in text for m in ("server returned", "connection", "timed out", "timeout", "http error", "tls", "ssl", "network")):
        return JobError("SOURCE_UNAVAILABLE", "The video could not be read from storage. Retrying.", True)
    if "matches no streams" in text or "stream specifier" in text:
        return JobError("NO_AUDIO", "This video has no audio track, so there is nothing to transcribe. Upload a version with sound.", False)
    if any(m in text for m in ("invalid data found", "moov atom not found", "error while decoding", "invalid nal")):
        return JobError("CORRUPT_MEDIA", "The audio in this file is damaged and could not be extracted.", False)
    return JobError("FFMPEG_FAILED", f"Extracting the audio failed: {scrub(stderr, 200) or 'unknown error'}", True)


async def extract_chunk(
    *,
    ffmpeg: str,
    source: str,
    out_path: Path,
    start: float,
    duration: float,
    timeout_factor: float,
    on_progress: Optional[ProgressFn] = None,
    is_cancelled: CancelledFn = lambda: False,
) -> None:
    """Writes one FLAC chunk. Raises JobCancelled if asked to stop, JobError on failure; always reaps ffmpeg."""
    args = build_ffmpeg_args(ffmpeg, source, str(out_path), start, duration)
    try:
        proc = await asyncio.create_subprocess_exec(
            *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
        )
    except FileNotFoundError as exc:
        raise JobError("WORKER_MISCONFIGURED", "ffmpeg is not installed on the worker.", True) from exc

    assert proc.stdout is not None and proc.stderr is not None
    # Drain stderr concurrently so a chatty ffmpeg can never block on a full pipe.
    stderr_task = asyncio.ensure_future(proc.stderr.read())
    loop = asyncio.get_event_loop()
    deadline = loop.time() + 300 + duration * timeout_factor

    async def stop() -> None:
        if proc.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                proc.kill()
        await proc.wait()

    try:
        while True:
            if is_cancelled():
                await stop()
                raise JobCancelled()
            if loop.time() > deadline:
                await stop()
                raise JobError("FFMPEG_TIMEOUT", "Extracting the audio took too long. Retrying.", True)
            try:
                raw = await asyncio.wait_for(proc.stdout.readline(), timeout=1.0)
            except asyncio.TimeoutError:
                continue
            if not raw:
                break  # EOF: ffmpeg has finished
            seconds = parse_progress_line(raw.decode("utf-8", "replace"))
            if seconds is not None and on_progress is not None and duration > 0:
                await on_progress(min(1.0, seconds / duration))
        await proc.wait()
        stderr = (await stderr_task).decode("utf-8", "replace")
    except BaseException:
        await stop()
        stderr_task.cancel()
        raise

    if proc.returncode != 0:
        raise classify_ffmpeg_failure(stderr)
    if not out_path.exists() or out_path.stat().st_size == 0:
        raise JobError("FFMPEG_FAILED", "Extracting the audio produced no output.", True)


async def verify_chunk(ffprobe: str, path: Path, expected_duration: float, timeout: float) -> float:
    """Confirms the file decodes and is as long as it should be. A silently truncated chunk would lose speech."""
    data = await run_ffprobe(ffprobe, str(path), timeout)
    try:
        actual = float((data.get("format") or {}).get("duration"))
    except (TypeError, ValueError) as exc:
        raise JobError("AUDIO_INVALID", "The extracted audio could not be read back. Retrying.", True) from exc
    tolerance = max(1.0, expected_duration * 0.01)
    if actual < expected_duration - tolerance:
        raise JobError(
            "AUDIO_TRUNCATED",
            f"The extracted audio is {actual:.1f}s but should be {expected_duration:.1f}s. Retrying.",
            True,
        )
    return actual
