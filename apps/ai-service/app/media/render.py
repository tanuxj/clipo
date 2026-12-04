"""Clip rendering (spec section 7, stages 10-12): one FFmpeg pass from the original to a finished MP4.

The command is a list of arguments, never a shell string; the only values that come from outside are numbers the
API validated and a fixed file name for the caption script (ASS), which is written to the work directory and read by
relative name, so no caption text ever appears on a command line or inside a filter expression.
"""

from pathlib import Path
from typing import Optional

from app.media.errors import JobError, scrub
from app.media.ffmpeg import CancelledFn, ProgressFn, run_ffmpeg
from app.media.probe import run_ffprobe

FPS = 30
SUBTITLE_FILE = "captions.ass"
MODES = ("fill", "blur")
# Loudness target for social video (EBU R128 style); one pass is enough for short clips.
LOUDNORM = "loudnorm=I=-16:TP=-1.5:LRA=11"


def build_video_filter(width: int, height: int, mode: str, center_x: float, with_subtitles: bool) -> str:
    """The video filter graph, ending at the labelled output [v].

    fill: crop a window of the target shape (centred on `center_x`, a fraction of the width) and scale it up.
    blur: show the whole picture, fitted, over a blurred copy of itself that fills the frame; nothing is cut off.
    """
    if mode not in MODES:
        raise ValueError(f"unknown mode {mode!r}")
    ratio = f"{width / height:.6f}"
    if mode == "fill":
        graph = (
            f"[0:v]crop=w='min(iw,ih*{ratio})':h='min(ih,iw/{ratio})'"
            f":x='clip({center_x:.4f}*iw-ow/2,0,iw-ow)':y='(ih-oh)/2',"
            f"scale={width}:{height}:flags=lanczos,setsar=1,fps={FPS}"
        )
    else:
        # The background is made small first (cheap), blurred, then scaled back up.
        sw, sh = max(2, width // 4 // 2 * 2), max(2, height // 4 // 2 * 2)
        graph = (
            f"[0:v]split=2[bg][fg];"
            f"[bg]scale={sw}:{sh}:force_original_aspect_ratio=increase,crop={sw}:{sh},boxblur=8:2,scale={width}:{height},setsar=1[b];"
            f"[fg]scale={width}:{height}:force_original_aspect_ratio=decrease,setsar=1[f];"
            f"[b][f]overlay=(W-w)/2:(H-h)/2,fps={FPS}"
        )
    if with_subtitles:
        graph += f",ass={SUBTITLE_FILE}"
    return graph + "[v]"


def build_args(
    ffmpeg: str,
    source: str,
    out_path: str,
    *,
    start: float,
    duration: float,
    width: int,
    height: int,
    mode: str,
    center_x: float,
    with_subtitles: bool,
) -> list[str]:
    return [
        ffmpeg,
        "-hide_banner",
        "-loglevel", "error",
        "-nostdin",
        "-y",
        "-ss", f"{start:.3f}",
        "-i", source,
        "-t", f"{duration:.3f}",
        "-filter_complex", build_video_filter(width, height, mode, center_x, with_subtitles),
        "-map", "[v]",
        "-map", "0:a:0?",
        "-af", f"{LOUDNORM},aresample=48000",
        "-c:v", "libx264",
        "-preset", "veryfast",
        "-crf", "21",
        "-profile:v", "high",
        "-pix_fmt", "yuv420p",
        "-c:a", "aac",
        "-b:a", "160k",
        "-ac", "2",
        "-movflags", "+faststart",
        "-progress", "pipe:1",
        "-nostats",
        out_path,
    ]


def classify_render_failure(stderr: str) -> JobError:
    text = stderr.lower()
    if any(m in text for m in ("server returned", "connection", "timed out", "timeout", "http error", "tls", "ssl", "network")):
        return JobError("SOURCE_UNAVAILABLE", "The original video could not be read from storage. Retrying.", True)
    if any(m in text for m in ("invalid data found", "moov atom not found", "error while decoding", "invalid nal")):
        return JobError("CORRUPT_MEDIA", "The original video is damaged and could not be rendered.", False)
    return JobError("FFMPEG_FAILED", f"Rendering the clip failed: {scrub(stderr, 200) or 'unknown error'}", True)


async def render_clip(
    *,
    ffmpeg: str,
    source: str,
    workdir: Path,
    out_name: str,
    start: float,
    duration: float,
    width: int,
    height: int,
    mode: str,
    center_x: float,
    subtitles: Optional[str],
    timeout_factor: float,
    on_progress: Optional[ProgressFn] = None,
    is_cancelled: CancelledFn = lambda: False,
) -> Path:
    """Renders to workdir/out_name. ffmpeg runs with the work directory as its cwd, so the caption script is found by name."""
    if subtitles:
        (workdir / SUBTITLE_FILE).write_text(subtitles, encoding="utf-8")
    out = workdir / out_name
    await run_ffmpeg(
        build_args(
            ffmpeg, source, out_name, start=start, duration=duration, width=width, height=height,
            mode=mode, center_x=center_x, with_subtitles=bool(subtitles),
        ),
        duration=duration,
        timeout_factor=timeout_factor,
        classify=classify_render_failure,
        on_progress=on_progress,
        is_cancelled=is_cancelled,
        cwd=str(workdir),
    )
    if not out.exists() or out.stat().st_size == 0:
        raise JobError("FFMPEG_FAILED", "Rendering produced no output.", True)
    return out


async def verify_render(ffprobe: str, path: Path, *, width: int, height: int, duration: float, timeout: float) -> dict:
    """Reads the finished file back: right picture size, H.264 video, AAC audio, and the length that was asked for.

    A render that silently came out short, silent or the wrong shape must never be uploaded and called done.
    """
    data = await run_ffprobe(ffprobe, str(path), timeout)
    streams = data.get("streams") or []
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
    if video is None or video.get("codec_name") != "h264":
        raise JobError("RENDER_INVALID", "The rendered clip has no H.264 video. Retrying.", True)
    if audio is None or audio.get("codec_name") != "aac":
        raise JobError("RENDER_INVALID", "The rendered clip has no AAC audio. Retrying.", True)
    if (video.get("width"), video.get("height")) != (width, height):
        raise JobError("RENDER_INVALID", f"The rendered clip is {video.get('width')}x{video.get('height')}, not {width}x{height}. Retrying.", True)
    try:
        actual = float((data.get("format") or {}).get("duration"))
    except (TypeError, ValueError) as exc:
        raise JobError("RENDER_INVALID", "The rendered clip's length could not be read. Retrying.", True) from exc
    if abs(actual - duration) > max(0.5, duration * 0.03):
        raise JobError("RENDER_INVALID", f"The rendered clip is {actual:.1f}s long but should be {duration:.1f}s. Retrying.", True)
    return {"sizeBytes": path.stat().st_size, "width": width, "height": height, "durationSeconds": round(actual, 3)}
