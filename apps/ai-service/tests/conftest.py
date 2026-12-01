import shutil
import subprocess
from pathlib import Path

import pytest

HAS_FFMPEG = bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))
needs_ffmpeg = pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg/ffprobe not installed")


def _ffmpeg(*args: str) -> None:
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *args], check=True)


@pytest.fixture(scope="session")
def media_dir(tmp_path_factory) -> Path:
    return tmp_path_factory.mktemp("media")


@pytest.fixture(scope="session")
def sample_video(media_dir) -> Path:
    """12.5 s of 320x240 test pattern with a sine tone."""
    path = media_dir / "sample.mp4"
    _ffmpeg(
        "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25:duration=12.5",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=12.5",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(path),
    )
    return path


@pytest.fixture(scope="session")
def silent_video(media_dir) -> Path:
    path = media_dir / "silent.mp4"
    _ffmpeg("-f", "lavfi", "-i", "testsrc=size=160x120:rate=25:duration=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(path))
    return path


@pytest.fixture(scope="session")
def audio_only(media_dir) -> Path:
    path = media_dir / "audio-only.m4a"
    _ffmpeg("-f", "lavfi", "-i", "sine=frequency=330:duration=3", "-c:a", "aac", str(path))
    return path


@pytest.fixture(scope="session")
def corrupt_video(media_dir, sample_video) -> Path:
    """A real mp4 with its head sliced off, so the moov atom is gone."""
    path = media_dir / "corrupt.mp4"
    data = sample_video.read_bytes()
    path.write_bytes(data[:4096])
    return path


@pytest.fixture(scope="session")
def garbage_file(media_dir) -> Path:
    path = media_dir / "garbage.mp4"
    path.write_bytes(b"\x00\x01not a video at all" * 500)
    return path
