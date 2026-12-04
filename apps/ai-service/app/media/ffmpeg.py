"""Running ffmpeg as a supervised subprocess: progress, cancellation, a deadline, and no process left behind."""

import asyncio
import contextlib
from typing import Awaitable, Callable, Optional

from app.media.errors import JobCancelled, JobError

ProgressFn = Callable[[float], Awaitable[None]]
CancelledFn = Callable[[], bool]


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


async def run_ffmpeg(
    args: list[str],
    *,
    duration: float,
    timeout_factor: float,
    classify: Callable[[str], JobError],
    on_progress: Optional[ProgressFn] = None,
    is_cancelled: CancelledFn = lambda: False,
    base_timeout: float = 300.0,
    cwd: Optional[str] = None,
) -> None:
    """Runs `args` (which must include `-progress pipe:1`). `duration` is the output length progress is measured against.

    Raises JobCancelled if asked to stop, JobError on failure or when the deadline (base_timeout + duration * timeout_factor)
    passes. ffmpeg is always killed and reaped, whatever happens.
    """
    try:
        proc = await asyncio.create_subprocess_exec(*args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, cwd=cwd)
    except FileNotFoundError as exc:
        raise JobError("WORKER_MISCONFIGURED", "ffmpeg is not installed on the worker.", True) from exc

    assert proc.stdout is not None and proc.stderr is not None
    # Drain stderr concurrently so a chatty ffmpeg can never block on a full pipe.
    stderr_task = asyncio.ensure_future(proc.stderr.read())
    loop = asyncio.get_event_loop()
    deadline = loop.time() + base_timeout + duration * timeout_factor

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
                raise JobError("FFMPEG_TIMEOUT", "Processing the video took too long. Retrying.", True)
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
        raise classify(stderr)
