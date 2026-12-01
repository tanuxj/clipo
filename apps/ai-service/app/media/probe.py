"""FFprobe inspection (spec section 7, stage 2). `parse_probe` is pure so it can be tested on fixtures."""

import asyncio
import json
from typing import Any, Optional

from app.media.errors import JobError, scrub

# Strings ffprobe prints when the data itself is bad, as opposed to the network or the tool failing.
_CORRUPT_MARKERS = (
    "invalid data found",
    "moov atom not found",
    "does not contain any stream",
    "end of file",
    "no such file or directory",  # local-path inputs in tests; never a transient network condition
    "could not find codec parameters",
    "invalid nal unit",
)
_UNREACHABLE_MARKERS = (
    "server returned",
    "connection",
    "timed out",
    "timeout",
    "name or service",
    "network",
    "http error",
    "tls",
    "ssl",
)

CORRUPT_MESSAGE = "The file is damaged or is not a video this service can read. Try exporting it again and re-uploading."


def _num(value: Any) -> Optional[float]:
    try:
        result = float(value)
    except (TypeError, ValueError):
        return None
    return result if result == result and result not in (float("inf"), float("-inf")) else None


def _int(value: Any) -> Optional[int]:
    n = _num(value)
    return None if n is None else int(n)


def _frame_rate(stream: dict) -> Optional[float]:
    for key in ("avg_frame_rate", "r_frame_rate"):
        raw = stream.get(key)
        if not isinstance(raw, str) or "/" not in raw:
            continue
        num, _, den = raw.partition("/")
        n, d = _num(num), _num(den)
        if n and d:
            return round(n / d, 3)
    return None


def _rotation(stream: dict) -> int:
    """Clockwise degrees a player must rotate the picture by: 0, 90, 180 or 270."""
    angle: Optional[float] = None
    for side in stream.get("side_data_list") or []:
        if isinstance(side, dict) and side.get("rotation") is not None:
            # displaymatrix rotation is counter-clockwise, so negate it for clockwise.
            angle = -(_num(side.get("rotation")) or 0.0)
            break
    if angle is None:
        angle = _num((stream.get("tags") or {}).get("rotate"))
    if angle is None:
        return 0
    return int(round(angle / 90.0)) % 4 * 90


def parse_probe(data: dict, expected_size: Optional[int] = None) -> dict:
    """Turns ffprobe's JSON into the shape the API stores. Raises JobError for unusable media."""
    fmt = data.get("format") or {}
    streams = [s for s in (data.get("streams") or []) if isinstance(s, dict)]

    # Cover art is reported as a video stream; it is not the video.
    video = next(
        (s for s in streams if s.get("codec_type") == "video" and not (s.get("disposition") or {}).get("attached_pic")),
        None,
    )
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)

    duration = _num(fmt.get("duration"))
    if not duration and video:
        duration = _num(video.get("duration"))
    if not duration or duration <= 0:
        raise JobError("DURATION_INVALID", "The duration of this video could not be determined. The file may be damaged.", False)
    if video is None:
        raise JobError("NO_VIDEO", "This file has no video stream. Upload a video file.", False)

    rotation = _rotation(video)
    width, height = _int(video.get("width")), _int(video.get("height"))
    if rotation in (90, 270):
        # Report the dimensions a viewer sees, not the sideways coded picture.
        width, height = height, width

    return {
        "durationSeconds": round(duration, 3),
        "container": str(fmt.get("format_name") or "unknown")[:128],
        "width": width,
        "height": height,
        "frameRate": _frame_rate(video),
        "bitrate": _int(fmt.get("bit_rate")),
        "rotation": rotation,
        "videoCodec": video.get("codec_name"),
        "audioCodec": audio.get("codec_name") if audio else None,
        "audioChannels": _int(audio.get("channels")) if audio else None,
        "audioSampleRate": _int(audio.get("sample_rate")) if audio else None,
        "hasAudio": audio is not None,
        "sizeBytes": _int(fmt.get("size")) or expected_size or 0,
        # A summary only: raw tags can hold personal data (titles, GPS) and are not stored.
        "streams": [
            {
                "index": s.get("index"),
                "type": s.get("codec_type"),
                "codec": s.get("codec_name"),
                "width": s.get("width"),
                "height": s.get("height"),
                "channels": s.get("channels"),
                "sampleRate": s.get("sample_rate"),
            }
            for s in streams[:16]
        ],
    }


def classify_failure(stderr: str) -> JobError:
    text = stderr.lower()
    if any(m in text for m in _UNREACHABLE_MARKERS):
        return JobError("SOURCE_UNAVAILABLE", "The video could not be read from storage. Retrying.", True)
    if any(m in text for m in _CORRUPT_MARKERS):
        return JobError("CORRUPT_MEDIA", CORRUPT_MESSAGE, False)
    # Unknown failures are retried a bounded number of times before giving up.
    return JobError("PROBE_FAILED", f"Inspecting the video failed: {scrub(stderr, 200) or 'unknown error'}", True)


async def run_ffprobe(ffprobe_path: str, source: str, timeout: float) -> dict:
    """Runs ffprobe on a URL or path. The source is passed as a single argv entry, never through a shell."""
    try:
        proc = await asyncio.create_subprocess_exec(
            ffprobe_path,
            "-v", "error",
            "-print_format", "json",
            "-show_format",
            "-show_streams",
            "-i", source,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
    except FileNotFoundError as exc:
        raise JobError("WORKER_MISCONFIGURED", "ffprobe is not installed on the worker.", True) from exc

    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except asyncio.TimeoutError as exc:
        proc.kill()
        await proc.wait()
        raise JobError("PROBE_TIMEOUT", "Inspecting the video took too long. Retrying.", True) from exc

    if proc.returncode != 0:
        raise classify_failure(stderr.decode("utf-8", "replace"))
    try:
        return json.loads(stdout)
    except json.JSONDecodeError as exc:
        raise JobError("PROBE_FAILED", "ffprobe returned unreadable output.", True) from exc


async def probe_media(ffprobe_path: str, source: str, timeout: float, expected_size: Optional[int] = None) -> dict:
    return parse_probe(await run_ffprobe(ffprobe_path, source, timeout), expected_size)
