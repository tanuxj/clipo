"""Scene detection and frame extraction (spec section 7, stage 5).

Cheap first, accurate where it counts:
  1. one ffmpeg pass over the original writes a small, low-frame-rate proxy (that pass is the only full decode);
  2. PySceneDetect looks for cuts on the proxy, which is fast and good enough to find a cut;
  3. a few representative frames are then cut from the ORIGINAL at full quality with fast seeks;
  4. OpenCV measures each frame (sharpness, exposure) and looks for face candidates.
Nothing here calls a model: this stage is local.
"""

import asyncio
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

from app.media.errors import JobError, scrub
from app.media.ffmpeg import CancelledFn, ProgressFn, run_ffmpeg

PROXY_FPS = 8
PROXY_WIDTH = 320
MAX_FACES = 30


# ---- planning (pure) ---------------------------------------------------------------------------


def normalize_scenes(raw: list[tuple[float, float]], duration: float) -> list[tuple[float, float]]:
    """Turns a detector's cut list into scenes that tile [0, duration] exactly.

    The detector runs on a proxy whose length can differ from the probed duration by a frame or two, and a video with no cuts
    yields no scenes at all. Result: starts at 0, each scene starts where the previous ended, ends at `duration`, none empty.
    """
    if duration <= 0:
        raise ValueError("duration must be positive")
    cuts = sorted({round(min(max(end, 0.0), duration), 3) for _start, end in raw})
    cuts = [c for c in cuts if 0.0 < c < duration]
    edges = [0.0, *cuts, round(duration, 3)]
    return [(edges[i], edges[i + 1]) for i in range(len(edges) - 1) if edges[i + 1] - edges[i] > 1e-3]


@dataclass(frozen=True)
class PlannedFrame:
    scene_index: int
    kind: str  # 'SCENE_KEY' | 'SAMPLE'
    timestamp: float


def plan_frames(scenes: list[tuple[float, float]], max_frames: int, sample_every: float) -> list[PlannedFrame]:
    """Chooses which moments to keep, within `max_frames`.

    Every scene's middle is a candidate "key" frame (a scene's representative picture). A scene longer than 1.5 x `sample_every`
    also gets extra samples spaced `sample_every` apart, so a long scene without cuts (a talking head) is still covered. When
    there are more candidates than the budget, key frames of the LONGEST scenes win (they cover the most video), then samples
    of the longest scenes. The result is in time order.
    """
    if max_frames <= 0:
        return []
    keys: list[tuple[float, PlannedFrame]] = []
    samples: list[tuple[float, PlannedFrame]] = []
    for i, (start, end) in enumerate(scenes):
        length = end - start
        mid = round(start + length / 2, 3)
        keys.append((length, PlannedFrame(i, "SCENE_KEY", mid)))
        if length > sample_every * 1.5:
            n = int(length // sample_every)
            for k in range(n):
                t = round(start + (k + 0.5) * (length / n), 3)
                if abs(t - mid) >= sample_every / 2:  # not on top of the key frame
                    samples.append((length, PlannedFrame(i, "SAMPLE", t)))

    chosen: list[PlannedFrame] = []
    for _length, f in sorted(keys, key=lambda x: (-x[0], x[1].timestamp)):
        if len(chosen) < max_frames:
            chosen.append(f)
    for _length, f in sorted(samples, key=lambda x: (-x[0], x[1].timestamp)):
        if len(chosen) < max_frames:
            chosen.append(f)
    return sorted(chosen, key=lambda f: (f.timestamp, f.kind))


# ---- ffmpeg steps --------------------------------------------------------------------------------


def classify_failure(stderr: str) -> JobError:
    text = stderr.lower()
    if any(m in text for m in ("server returned", "connection", "timed out", "timeout", "http error", "tls", "ssl", "network")):
        return JobError("SOURCE_UNAVAILABLE", "The video could not be read from storage. Retrying.", True)
    if any(m in text for m in ("invalid data found", "moov atom not found", "error while decoding", "invalid nal")):
        return JobError("CORRUPT_MEDIA", "The video is damaged and could not be analysed.", False)
    return JobError("FFMPEG_FAILED", f"Reading the video failed: {scrub(stderr, 200) or 'unknown error'}", True)


def proxy_args(ffmpeg: str, source: str, out: str) -> list[str]:
    return [
        ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
        "-i", source,
        "-an", "-sn",
        "-vf", f"fps={PROXY_FPS},scale={PROXY_WIDTH}:-2:flags=fast_bilinear",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "35", "-pix_fmt", "yuv420p",
        "-progress", "pipe:1",
        out,
    ]


async def build_proxy(
    *,
    ffmpeg: str,
    source: str,
    out_path: Path,
    duration: float,
    timeout_factor: float,
    on_progress: Optional[ProgressFn] = None,
    is_cancelled: CancelledFn = lambda: False,
) -> None:
    await run_ffmpeg(
        proxy_args(ffmpeg, source, str(out_path)),
        duration=duration,
        timeout_factor=timeout_factor,
        classify=classify_failure,
        on_progress=on_progress,
        is_cancelled=is_cancelled,
        base_timeout=600.0,
    )
    if not out_path.exists() or out_path.stat().st_size == 0:
        raise JobError("FFMPEG_FAILED", "Preparing the video for scene detection produced no output.", True)


def frame_args(ffmpeg: str, source: str, timestamp: float, out: str, max_width: int) -> list[str]:
    return [
        ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
        "-ss", f"{timestamp:.3f}",
        "-i", source,
        "-frames:v", "1",
        "-vf", f"scale='min({max_width},iw)':-2",
        "-q:v", "3",
        "-progress", "pipe:1",
        out,
    ]


async def extract_frame(
    *,
    ffmpeg: str,
    source: str,
    timestamp: float,
    out_path: Path,
    max_width: int,
    is_cancelled: CancelledFn = lambda: False,
) -> None:
    await run_ffmpeg(
        frame_args(ffmpeg, source, timestamp, str(out_path), max_width),
        duration=1.0,
        timeout_factor=1.0,
        classify=classify_failure,
        is_cancelled=is_cancelled,
        base_timeout=120.0,
    )
    if not out_path.exists() or out_path.stat().st_size == 0:
        raise JobError("FRAME_FAILED", f"Could not extract a frame at {timestamp:.1f}s.", True)


# ---- OpenCV steps (CPU-bound: call through asyncio.to_thread) ----------------------------------------------


def detect_scenes(proxy_path: Path, threshold: float, min_scene_seconds: float) -> list[tuple[float, float]]:
    """Cut list from PySceneDetect's ContentDetector. May be empty (no cuts); callers normalise."""
    from scenedetect import ContentDetector, detect

    min_len = max(1, int(math.ceil(min_scene_seconds * PROXY_FPS)))
    scenes = detect(str(proxy_path), ContentDetector(threshold=threshold, min_scene_len=min_len))
    return [(start.get_seconds(), end.get_seconds()) for start, end in scenes]


def analyze_frame(path: Path) -> dict:
    """Size, sharpness, exposure and face candidates of one JPEG.

    Sharpness is the variance of the Laplacian on a picture capped at 640 px wide, so values are comparable between videos
    of different resolution. Faces come from OpenCV's Haar cascade: frontal faces only, no identity, and it will miss turned
    heads and sometimes see faces that are not there. Boxes are 0-1 fractions of the picture.
    """
    import cv2

    img = cv2.imread(str(path))
    if img is None:
        raise JobError("FRAME_FAILED", "An extracted frame could not be read back.", True)
    height, width = img.shape[:2]
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    if width > 640:
        scale = 640 / width
        small = cv2.resize(gray, (640, max(1, int(round(height * scale)))), interpolation=cv2.INTER_AREA)
    else:
        small = gray
    sh, sw = small.shape[:2]

    sharpness = float(cv2.Laplacian(small, cv2.CV_64F).var())
    brightness = float(small.mean())

    cascade = _cascade()
    min_side = max(24, int(0.05 * sw))
    found = cascade.detectMultiScale(small, scaleFactor=1.1, minNeighbors=6, minSize=(min_side, min_side))
    faces = []
    for x, y, w, h in found:
        faces.append(
            {
                "x": round(max(0.0, x / sw), 4),
                "y": round(max(0.0, y / sh), 4),
                "w": round(min(1.0, w / sw), 4),
                "h": round(min(1.0, h / sh), 4),
            }
        )
    faces = [f for f in faces if f["x"] + f["w"] <= 1.0 and f["y"] + f["h"] <= 1.0]
    faces.sort(key=lambda f: f["w"] * f["h"], reverse=True)
    return {
        "width": int(width),
        "height": int(height),
        "sharpness": round(sharpness, 3),
        "brightness": round(brightness, 2),
        "faces": faces[:MAX_FACES],
    }


_CASCADE = None


def _cascade():
    global _CASCADE
    if _CASCADE is None:
        import cv2

        path = cv2.data.haarcascades + "haarcascade_frontalface_default.xml"
        cascade = cv2.CascadeClassifier(path)
        if cascade.empty():
            raise JobError("WORKER_MISCONFIGURED", "The face detector model could not be loaded on the worker.", False)
        _CASCADE = cascade
    return _CASCADE


async def analyze_frame_async(path: Path) -> dict:
    return await asyncio.to_thread(analyze_frame, path)


async def detect_scenes_async(proxy_path: Path, threshold: float, min_scene_seconds: float) -> list[tuple[float, float]]:
    return await asyncio.to_thread(detect_scenes, proxy_path, threshold, min_scene_seconds)
