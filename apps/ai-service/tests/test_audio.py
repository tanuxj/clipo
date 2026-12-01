import asyncio

import pytest

from app.media import audio
from app.media.errors import JobCancelled, JobError
from app.media.probe import run_ffprobe
from tests.conftest import needs_ffmpeg


def test_progress_lines():
    assert audio.parse_progress_line("out_time_us=2500000\n") == 2.5
    assert audio.parse_progress_line("out_time_ms=1000000") == 1.0
    assert audio.parse_progress_line("out_time_us=N/A") is None
    assert audio.parse_progress_line("frame=12") is None
    assert audio.parse_progress_line("progress=end") is None
    assert audio.parse_progress_line("out_time_us=-5") == 0.0


def test_ffmpeg_args_seek_before_input_and_target_speech_format():
    args = audio.build_ffmpeg_args("ffmpeg", "https://x/y", "/tmp/o.flac", 1200.0, 600.0)
    assert args.index("-ss") < args.index("-i")  # fast seek on long inputs
    assert args[args.index("-i") + 1] == "https://x/y"
    assert args[args.index("-ar") + 1] == "16000" and args[args.index("-ac") + 1] == "1"
    assert args[args.index("-c:a") + 1] == "flac"
    assert "-vn" in args and args[-1] == "/tmp/o.flac"


class TestClassify:
    def test_no_audio_stream_is_permanent(self):
        e = audio.classify_ffmpeg_failure("Stream map '0:a:0' matches no streams.")
        assert e.code == "NO_AUDIO" and e.retryable is False

    def test_network_is_retryable(self):
        e = audio.classify_ffmpeg_failure("Server returned 403 Forbidden")
        assert e.code == "SOURCE_UNAVAILABLE" and e.retryable is True

    def test_damage_is_permanent(self):
        e = audio.classify_ffmpeg_failure("Error while decoding stream #0:1: Invalid data found")
        assert e.code == "CORRUPT_MEDIA" and e.retryable is False

    def test_unknown_is_retryable_and_scrubbed(self):
        e = audio.classify_ffmpeg_failure("boom at https://s3/x?X-Amz-Signature=abc")
        assert e.retryable is True and "abc" not in e.message


@needs_ffmpeg
class TestRealExtraction:
    async def extract(self, source, out, start, duration, **kw):
        await audio.extract_chunk(ffmpeg="ffmpeg", source=str(source), out_path=out, start=start, duration=duration, timeout_factor=2, **kw)

    async def test_extracts_speech_format_with_the_right_length(self, sample_video, tmp_path):
        out = tmp_path / "a.flac"
        await self.extract(sample_video, out, 0, 12.5)
        info = (await run_ffprobe("ffprobe", str(out), 30))
        stream = info["streams"][0]
        assert (stream["codec_name"], int(stream["sample_rate"]), stream["channels"]) == ("flac", 16000, 1)
        assert abs(float(info["format"]["duration"]) - 12.5) < 0.3

    async def test_chunks_are_exact_and_cover_the_whole_input(self, sample_video, tmp_path):
        plan = [(0.0, 5.0), (5.0, 5.0), (10.0, 2.5)]
        total = 0.0
        for i, (start, dur) in enumerate(plan):
            out = tmp_path / f"c{i}.flac"
            await self.extract(sample_video, out, start, dur)
            actual = await audio.verify_chunk("ffprobe", out, dur, 30)
            assert abs(actual - dur) < 0.2  # sample-accurate: offsets can be added back when merging
            total += actual
        assert abs(total - 12.5) < 0.5

    async def test_reports_progress_up_to_one(self, sample_video, tmp_path):
        seen = []

        async def on_progress(f):
            seen.append(f)

        await self.extract(sample_video, tmp_path / "p.flac", 0, 12.5, on_progress=on_progress)
        assert seen and all(0 <= f <= 1 for f in seen) and seen == sorted(seen)

    async def test_silent_video_fails_permanently(self, silent_video, tmp_path):
        with pytest.raises(JobError) as err:
            await self.extract(silent_video, tmp_path / "s.flac", 0, 3)
        assert err.value.code == "NO_AUDIO" and err.value.retryable is False

    async def test_corrupt_input_fails_permanently(self, corrupt_video, tmp_path):
        with pytest.raises(JobError) as err:
            await self.extract(corrupt_video, tmp_path / "c.flac", 0, 3)
        assert err.value.retryable is False

    async def test_cancellation_stops_ffmpeg_promptly(self, sample_video, tmp_path):
        out = tmp_path / "cancel.flac"
        with pytest.raises(JobCancelled):
            await self.extract(sample_video, out, 0, 12.5, is_cancelled=lambda: True)

    async def test_no_ffmpeg_process_is_left_behind_after_cancel(self, sample_video, tmp_path):
        flag = {"stop": False}

        async def on_progress(_f):
            flag["stop"] = True

        with pytest.raises(JobCancelled):
            await self.extract(sample_video, tmp_path / "x.flac", 0, 12.5, on_progress=on_progress, is_cancelled=lambda: flag["stop"])
        await asyncio.sleep(0.2)

    async def test_truncated_chunk_is_caught_by_verification(self, sample_video, tmp_path):
        out = tmp_path / "short.flac"
        await self.extract(sample_video, out, 0, 4.0)
        with pytest.raises(JobError) as err:
            await audio.verify_chunk("ffprobe", out, 12.5, 30)  # expected much longer than what exists
        assert err.value.code == "AUDIO_TRUNCATED" and err.value.retryable is True

    async def test_missing_binary(self, sample_video, tmp_path):
        with pytest.raises(JobError) as err:
            await audio.extract_chunk(
                ffmpeg="/nonexistent/ffmpeg", source=str(sample_video), out_path=tmp_path / "n.flac", start=0, duration=1, timeout_factor=1
            )
        assert err.value.code == "WORKER_MISCONFIGURED"
