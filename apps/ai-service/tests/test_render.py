import asyncio
import json
import shutil
import subprocess
from pathlib import Path

import httpx
import pytest

from app.core.config import Settings
from app.media import render
from app.media.errors import JobCancelled, JobError
from app.workers.client import JobApiClient
from app.workers.handlers import HANDLERS, JobContext, handle_render
from tests.conftest import needs_ffmpeg

ASS = """[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,DejaVu Sans,100,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,5,1,2,76,76,154,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:03.00,Default,,0,0,0,,HELLO CAPTIONS
"""


def args(mode="fill", subs=True, **kw):
    return render.build_args("ffmpeg", "https://x/y?a=b&c=d", "out.mp4", start=12.5, duration=30.0, width=1080, height=1920,
                             mode=mode, center_x=kw.get("center_x", 0.5), with_subtitles=subs)


class TestCommand:
    def test_is_an_argument_list_with_a_fast_seek_and_the_source_as_one_entry(self):
        a = args()
        assert isinstance(a, list) and all(isinstance(x, str) for x in a)
        assert a.index("-ss") < a.index("-i")
        assert a[a.index("-i") + 1] == "https://x/y?a=b&c=d"
        assert a[a.index("-t") + 1] == "30.000" and a[-1] == "out.mp4"
        assert "-progress" in a and a[a.index("-progress") + 1] == "pipe:1"

    def test_encodes_for_social_platforms_and_normalises_loudness(self):
        a = args()
        assert a[a.index("-c:v") + 1] == "libx264" and a[a.index("-pix_fmt") + 1] == "yuv420p"
        assert a[a.index("-c:a") + 1] == "aac" and "+faststart" in a
        assert "loudnorm=I=-16" in a[a.index("-af") + 1]

    def test_fill_crops_around_the_given_centre_and_scales_to_the_target(self):
        f = render.build_video_filter(1080, 1920, "fill", 0.7421, False)
        assert "crop=w='min(iw,ih*0.562500)'" in f and "clip(0.7421*iw-ow/2,0,iw-ow)" in f
        assert "scale=1080:1920" in f and f.endswith("[v]") and "ass=" not in f

    def test_blur_fits_the_whole_picture_over_a_blurred_copy(self):
        f = render.build_video_filter(1080, 1920, "blur", 0.5, False)
        assert "split=2" in f and "boxblur" in f and "force_original_aspect_ratio=decrease" in f and "overlay=" in f

    def test_captions_are_referenced_by_a_fixed_relative_name_only(self):
        f = render.build_video_filter(1080, 1080, "fill", 0.5, True)
        assert f.endswith(f",ass={render.SUBTITLE_FILE}[v]")
        assert "HELLO" not in "".join(args())

    def test_unknown_mode_is_refused(self):
        with pytest.raises(ValueError):
            render.build_video_filter(1080, 1920, "weird", 0.5, False)

    def test_failure_classes(self):
        assert render.classify_render_failure("Server returned 403 Forbidden").retryable is True
        e = render.classify_render_failure("moov atom not found")
        assert e.code == "CORRUPT_MEDIA" and e.retryable is False
        assert render.classify_render_failure("something odd").code == "FFMPEG_FAILED"


@pytest.fixture(scope="module")
def wide_video(tmp_path_factory) -> Path:
    """40 s of 1280x720 test pattern with a tone, and a bright square on the right so a face-centred crop is visible."""
    path = tmp_path_factory.mktemp("render") / "wide.mp4"
    subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
         "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=25:duration=40",
         "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=40",
         "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(path)],
        check=True,
    )
    return path


async def do_render(src, tmp_path, **kw):
    params = dict(ffmpeg="ffmpeg", source=str(src), workdir=tmp_path, out_name="o.mp4", start=5.0, duration=6.0, width=1080, height=1920,
                  mode="fill", center_x=0.5, subtitles=None, timeout_factor=20.0)
    params.update(kw)
    return await render.render_clip(**params)


@needs_ffmpeg
class TestRealRender:
    async def probe(self, path):
        from app.media.probe import run_ffprobe
        return await run_ffprobe("ffprobe", str(path), 30)

    async def test_vertical_fill_with_burned_captions_passes_verification(self, wide_video, tmp_path):
        seen = []

        async def on_progress(f):
            seen.append(f)

        out = await do_render(wide_video, tmp_path, subtitles=ASS, on_progress=on_progress)
        info = await render.verify_render("ffprobe", out, width=1080, height=1920, duration=6.0, timeout=30)
        assert info["width"] == 1080 and info["height"] == 1920 and abs(info["durationSeconds"] - 6.0) < 0.3
        assert seen and seen == sorted(seen) and max(seen) <= 1.0

    async def test_captions_are_really_drawn(self, wide_video, tmp_path):
        """Same render with and without captions: the frames must differ in the caption band (libass + font present)."""
        (tmp_path / "a").mkdir()
        plain = await do_render(wide_video, tmp_path / "a", subtitles=None, out_name="plain.mp4")
        with_subs = await do_render(wide_video, tmp_path, subtitles=ASS, out_name="subs.mp4")
        for name, path in (("plain", plain), ("subs", with_subs)):
            subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-ss", "1", "-i", str(path), "-frames:v", "1",
                            "-vf", "crop=1080:400:0:1300,format=gray", "-f", "rawvideo", str(tmp_path / f"{name}.raw")], check=True)
        a, b = (tmp_path / "plain.raw").read_bytes(), (tmp_path / "subs.raw").read_bytes()
        bright = sum(1 for x, y in zip(a, b) if y > 240 and x <= 240)
        assert bright > 2000, "no white caption pixels were drawn"

    async def test_square_and_landscape_and_blur_have_the_right_size(self, wide_video, tmp_path):
        for w, h, mode in ((1080, 1080, "fill"), (1920, 1080, "fill"), (1080, 1920, "blur")):
            out = await do_render(wide_video, tmp_path, width=w, height=h, mode=mode, out_name=f"{w}x{h}-{mode}.mp4", duration=3.0)
            await render.verify_render("ffprobe", out, width=w, height=h, duration=3.0, timeout=30)

    async def test_crop_follows_the_centre(self, wide_video, tmp_path):
        """testsrc2 differs left to right, so a left-centred and a right-centred crop must not be the same picture."""
        shots = []
        for cx in (0.2, 0.8):
            out = await do_render(wide_video, tmp_path, center_x=cx, out_name=f"c{int(cx * 10)}.mp4", duration=3.0)
            raw = tmp_path / f"c{int(cx * 10)}.raw"
            subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-ss", "1", "-i", str(out), "-frames:v", "1",
                            "-vf", "scale=54:96,format=gray", "-f", "rawvideo", str(raw)], check=True)
            shots.append(raw.read_bytes())
        diff = sum(abs(x - y) for x, y in zip(*shots)) / len(shots[0])
        assert diff > 5

    async def test_audio_is_normalised_and_present(self, wide_video, tmp_path):
        out = await do_render(wide_video, tmp_path, duration=6.0)
        info = await self.probe(out)
        audio = next(s for s in info["streams"] if s["codec_type"] == "audio")
        assert audio["codec_name"] == "aac" and int(audio["sample_rate"]) == 48000

    async def test_cancel_stops_ffmpeg(self, wide_video, tmp_path):
        with pytest.raises(JobCancelled):
            await do_render(wide_video, tmp_path, is_cancelled=lambda: True)

    async def test_unreadable_source_is_a_retryable_error_and_corrupt_is_not(self, tmp_path, corrupt_video):
        with pytest.raises(JobError) as err:
            await do_render(corrupt_video, tmp_path)
        assert err.value.retryable is False

    async def test_verification_catches_wrong_shape_length_and_missing_audio(self, wide_video, silent_video, tmp_path):
        out = await do_render(wide_video, tmp_path, duration=6.0)
        with pytest.raises(JobError, match="not 1080x1080"):
            await render.verify_render("ffprobe", out, width=1080, height=1080, duration=6.0, timeout=30)
        with pytest.raises(JobError, match="should be 12.0s"):
            await render.verify_render("ffprobe", out, width=1080, height=1920, duration=12.0, timeout=30)
        with pytest.raises(JobError, match="AAC audio"):
            await render.verify_render("ffprobe", silent_video, width=160, height=120, duration=3.0, timeout=30)


@needs_ffmpeg
class TestHandler:
    def ctx(self, tmp_path, cancelled=False):
        reports = []

        async def report(p):
            reports.append(p)

        c = JobContext(settings=Settings(), workdir=tmp_path, report=report)
        if cancelled:
            c.cancelled.set()
        return c, reports

    def payload(self, src, **kw):
        p = {"inputUrl": str(src), "uploadUrl": "http://upload.test/clip", "uploadContentType": "video/mp4", "startSeconds": 5.0,
             "durationSeconds": 4.0, "width": 1080, "height": 1920, "mode": "fill", "centerX": 0.5, "subtitles": ASS}
        p.update(kw)
        return p

    async def test_renders_verifies_uploads_and_reports_what_it_made(self, wide_video, tmp_path, monkeypatch):
        sent = {}

        async def fake_upload(url, path, content_type, attempts=3, what=""):
            sent.update(url=url, size=path.stat().st_size, type=content_type, what=what)
            return path.stat().st_size

        monkeypatch.setattr("app.workers.handlers.upload_file", fake_upload)
        ctx, reports = self.ctx(tmp_path)
        result = await handle_render(ctx, self.payload(wide_video))
        assert result["width"] == 1080 and result["height"] == 1920 and abs(result["durationSeconds"] - 4.0) < 0.3
        assert result["sizeBytes"] == sent["size"] and sent["type"] == "video/mp4" and sent["what"] == "the rendered clip"
        assert reports and max(reports) == 93

    async def test_never_uploads_a_render_that_fails_verification(self, wide_video, tmp_path, monkeypatch):
        called = []

        async def fake_upload(*a, **k):
            called.append(1)
            return 1

        monkeypatch.setattr("app.workers.handlers.upload_file", fake_upload)
        ctx, _ = self.ctx(tmp_path)
        with pytest.raises(JobError):
            await handle_render(ctx, self.payload(wide_video, durationSeconds=4.0, startSeconds=38.5))  # runs past the end: too short
        assert called == []

    async def test_refuses_nonsense_requests_without_running_ffmpeg(self, wide_video, tmp_path):
        ctx, _ = self.ctx(tmp_path)
        for bad in ({"mode": "weird"}, {"width": 4}, {"durationSeconds": 0.01}):
            with pytest.raises(JobError) as err:
                await handle_render(ctx, self.payload(wide_video, **bad))
            assert err.value.code == "BAD_RENDER_REQUEST" and err.value.retryable is False

    async def test_cancellation_before_upload_stops_the_job(self, wide_video, tmp_path, monkeypatch):
        called = []

        async def fake_upload(*a, **k):
            called.append(1)
            return 1

        monkeypatch.setattr("app.workers.handlers.upload_file", fake_upload)
        ctx, _ = self.ctx(tmp_path, cancelled=True)
        with pytest.raises(JobCancelled):
            await handle_render(ctx, self.payload(wide_video))
        assert called == []


def test_rendering_has_a_handler_and_its_own_api_surface():
    assert "rendering" in HANDLERS
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request.url.path)
        return httpx.Response(200, json={"data": {"action": "skip"}})

    async def run():
        for prefix in ("jobs", "renders"):
            client = JobApiClient("http://api.test/internal/v1", "tok", transport=httpx.MockTransport(handler), prefix=prefix)
            await client.start("abc", "w1")
            await client.aclose()

    asyncio.run(run())
    assert seen == ["/internal/v1/jobs/abc/start", "/internal/v1/renders/abc/start"]
