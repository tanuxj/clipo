import pytest

from app.media.errors import JobError, scrub
from app.media.probe import classify_failure, parse_probe, probe_media
from tests.conftest import needs_ffmpeg

FFPROBE = "ffprobe"

BASE = {
    "format": {"format_name": "mov,mp4,m4a,3gp,3g2,mj2", "duration": "125.504000", "bit_rate": "1200000", "size": "18800000"},
    "streams": [
        {"index": 0, "codec_type": "video", "codec_name": "h264", "width": 1920, "height": 1080, "avg_frame_rate": "30000/1001"},
        {"index": 1, "codec_type": "audio", "codec_name": "aac", "channels": 2, "sample_rate": "48000"},
    ],
}


def test_parses_a_typical_file():
    p = parse_probe(BASE)
    assert p["durationSeconds"] == 125.504
    assert (p["width"], p["height"], p["rotation"]) == (1920, 1080, 0)
    assert p["frameRate"] == 29.97
    assert p["bitrate"] == 1_200_000
    assert p["videoCodec"] == "h264" and p["audioCodec"] == "aac"
    assert p["audioChannels"] == 2 and p["audioSampleRate"] == 48_000
    assert p["hasAudio"] is True
    assert p["sizeBytes"] == 18_800_000


def test_reports_viewer_dimensions_for_rotated_phone_video():
    data = {**BASE, "streams": [{**BASE["streams"][0], "width": 1920, "height": 1080, "side_data_list": [{"rotation": -90}]}, BASE["streams"][1]]}
    p = parse_probe(data)
    assert p["rotation"] == 90
    assert (p["width"], p["height"]) == (1080, 1920)


@pytest.mark.parametrize("raw,expected", [(90, 90), (-90, 270), (180, 180), (-180, 180), (270, 270), (0, 0), (360, 0)])
def test_rotation_from_the_legacy_tag(raw, expected):
    video = {**BASE["streams"][0], "tags": {"rotate": str(raw)}}
    assert parse_probe({**BASE, "streams": [video, BASE["streams"][1]]})["rotation"] == expected


def test_a_file_without_audio_is_reported_not_rejected_here():
    p = parse_probe({**BASE, "streams": [BASE["streams"][0]]})
    assert p["hasAudio"] is False and p["audioCodec"] is None and p["audioChannels"] is None


def test_cover_art_is_not_a_video_stream():
    art = {"index": 0, "codec_type": "video", "codec_name": "mjpeg", "width": 500, "height": 500, "disposition": {"attached_pic": 1}}
    with pytest.raises(JobError) as err:
        parse_probe({**BASE, "streams": [art, BASE["streams"][1]]})
    assert err.value.code == "NO_VIDEO" and err.value.retryable is False


@pytest.mark.parametrize("duration", [None, "N/A", "0", "-3", "nan"])
def test_unusable_duration_is_a_permanent_error(duration):
    fmt = {**BASE["format"]}
    fmt.pop("duration")
    if duration is not None:
        fmt["duration"] = duration
    with pytest.raises(JobError) as err:
        parse_probe({"format": fmt, "streams": BASE["streams"]})
    assert err.value.code == "DURATION_INVALID" and err.value.retryable is False


def test_falls_back_to_the_stream_duration():
    fmt = {k: v for k, v in BASE["format"].items() if k != "duration"}
    video = {**BASE["streams"][0], "duration": "9.5"}
    assert parse_probe({"format": fmt, "streams": [video, BASE["streams"][1]]})["durationSeconds"] == 9.5


def test_zero_frame_rate_is_unknown_not_a_crash():
    video = {**BASE["streams"][0], "avg_frame_rate": "0/0", "r_frame_rate": "0/0"}
    assert parse_probe({**BASE, "streams": [video, BASE["streams"][1]]})["frameRate"] is None


def test_does_not_keep_raw_tags():
    video = {**BASE["streams"][0], "tags": {"location": "+37.7749-122.4194/", "title": "private"}}
    stored = parse_probe({**BASE, "streams": [video, BASE["streams"][1]]})
    assert "location" not in str(stored) and "private" not in str(stored)


def test_size_falls_back_to_what_the_api_expected():
    fmt = {k: v for k, v in BASE["format"].items() if k != "size"}
    assert parse_probe({**BASE, "format": fmt}, expected_size=1234)["sizeBytes"] == 1234


class TestClassifyFailure:
    @pytest.mark.parametrize("stderr", ["moov atom not found", "Invalid data found when processing input", "x: End of file"])
    def test_bad_data_is_permanent(self, stderr):
        e = classify_failure(stderr)
        assert e.code == "CORRUPT_MEDIA" and e.retryable is False

    @pytest.mark.parametrize("stderr", ["Server returned 403 Forbidden (access denied)", "Connection reset by peer", "Operation timed out"])
    def test_network_trouble_is_retryable(self, stderr):
        e = classify_failure(stderr)
        assert e.code == "SOURCE_UNAVAILABLE" and e.retryable is True

    def test_unknown_is_retryable_but_never_leaks_a_signed_url(self):
        e = classify_failure("weird failure reading https://s3.example.com/key?X-Amz-Signature=secret123 now")
        assert e.retryable is True
        assert "secret123" not in e.message and "s3.example.com" not in e.message


def test_scrub_removes_urls_and_truncates():
    assert scrub("see https://a.b/c?sig=1 and http://x.y") == "see <url> and <url>"
    assert len(scrub("x" * 1000, 50)) == 50


@needs_ffmpeg
class TestRealFfprobe:
    async def test_probes_a_real_video(self, sample_video):
        p = await probe_media(FFPROBE, str(sample_video), 30)
        assert abs(p["durationSeconds"] - 12.5) < 0.3
        assert (p["width"], p["height"]) == (320, 240)
        assert p["frameRate"] == 25.0
        assert p["videoCodec"] == "h264" and p["audioCodec"] == "aac"
        assert p["hasAudio"] is True and p["audioSampleRate"] == 44_100
        assert p["sizeBytes"] == sample_video.stat().st_size

    async def test_reports_a_silent_video(self, silent_video):
        p = await probe_media(FFPROBE, str(silent_video), 30)
        assert p["hasAudio"] is False

    async def test_rejects_audio_only_files(self, audio_only):
        with pytest.raises(JobError) as err:
            await probe_media(FFPROBE, str(audio_only), 30)
        assert err.value.code == "NO_VIDEO"

    async def test_truncated_file_is_corrupt_not_retryable(self, corrupt_video):
        with pytest.raises(JobError) as err:
            await probe_media(FFPROBE, str(corrupt_video), 30)
        assert err.value.retryable is False

    async def test_garbage_is_corrupt_not_retryable(self, garbage_file):
        with pytest.raises(JobError) as err:
            await probe_media(FFPROBE, str(garbage_file), 30)
        assert err.value.code == "CORRUPT_MEDIA" and err.value.retryable is False

    async def test_a_hostile_file_name_is_not_interpreted(self, sample_video, tmp_path):
        weird = tmp_path / "a b; echo pwned $(id) `x`.mp4"
        weird.write_bytes(sample_video.read_bytes())
        assert (await probe_media(FFPROBE, str(weird), 30))["hasAudio"] is True

    async def test_missing_binary_is_a_retryable_misconfiguration(self, sample_video):
        with pytest.raises(JobError) as err:
            await probe_media("/nonexistent/ffprobe", str(sample_video), 30)
        assert err.value.code == "WORKER_MISCONFIGURED"
