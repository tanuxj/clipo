import json
from pathlib import Path

import pytest

from app.core.config import Settings
from app.media import scenes as sm
from app.media.errors import JobCancelled, JobError
from app.workers.handlers import JobContext, handle_scenes
from tests.conftest import _ffmpeg, needs_ffmpeg

# ---- pure planning ------------------------------------------------------------------------------


class TestNormalizeScenes:
    def test_no_cuts_means_one_scene_for_the_whole_video(self):
        assert sm.normalize_scenes([], 60.0) == [(0.0, 60.0)]

    def test_turns_detector_output_into_an_exact_tiling(self):
        scenes = sm.normalize_scenes([(0.0, 10.04), (10.04, 25.5), (25.5, 59.9)], 60.0)
        assert scenes == [(0.0, 10.04), (10.04, 25.5), (25.5, 59.9), (59.9, 60.0)]
        assert scenes[0][0] == 0.0 and scenes[-1][1] == 60.0
        for (a, b), (c, d) in zip(scenes, scenes[1:]):
            assert b == c and b > a and d > c

    def test_ignores_cuts_outside_the_video_and_duplicates(self):
        scenes = sm.normalize_scenes([(0, 5), (0, 5), (5, 99), (99, 120)], 30.0)
        assert scenes == [(0.0, 5.0), (5.0, 30.0)]

    def test_a_detector_that_runs_a_frame_long_does_not_create_a_sliver(self):
        scenes = sm.normalize_scenes([(0, 20.0), (20.0, 60.0004)], 60.0)
        assert scenes == [(0.0, 20.0), (20.0, 60.0)]

    def test_rejects_a_nonsense_duration(self):
        with pytest.raises(ValueError):
            sm.normalize_scenes([], 0)


class TestPlanFrames:
    def test_one_key_frame_in_the_middle_of_each_scene(self):
        plan = sm.plan_frames([(0, 10), (10, 30)], 50, 15)
        keys = [(f.scene_index, f.timestamp) for f in plan if f.kind == "SCENE_KEY"]
        assert keys == [(0, 5.0), (1, 20.0)]

    def test_a_long_scene_without_cuts_still_gets_samples_across_it(self):
        plan = sm.plan_frames([(0, 120)], 50, 15)
        assert any(f.kind == "SAMPLE" for f in plan)
        times = [f.timestamp for f in plan]
        assert max(times) - min(times) > 90  # covers the scene, not just its middle

    def test_samples_do_not_sit_on_top_of_the_key_frame(self):
        plan = sm.plan_frames([(0, 100)], 50, 15)
        key = next(f.timestamp for f in plan if f.kind == "SCENE_KEY")
        assert all(abs(f.timestamp - key) >= 7.5 - 1e-9 for f in plan if f.kind == "SAMPLE")

    def test_a_short_scene_gets_no_samples(self):
        assert [f.kind for f in sm.plan_frames([(0, 20)], 50, 15)] == ["SCENE_KEY"]

    def test_respects_the_budget_and_prefers_the_longest_scenes(self):
        scenes = [(0, 3), (3, 60), (60, 62), (62, 100)]
        plan = sm.plan_frames(scenes, 2, 15)
        assert len(plan) == 2
        assert {f.scene_index for f in plan} == {1, 3}  # the two longest scenes

    def test_key_frames_beat_samples_when_the_budget_is_tight(self):
        plan = sm.plan_frames([(0, 200), (200, 210)], 2, 15)
        assert all(f.kind == "SCENE_KEY" for f in plan)

    def test_is_in_time_order_and_every_frame_lies_inside_its_scene(self):
        scenes = [(0, 8), (8, 90), (90, 91), (91, 250)]
        plan = sm.plan_frames(scenes, 40, 12)
        assert [f.timestamp for f in plan] == sorted(f.timestamp for f in plan)
        for f in plan:
            start, end = scenes[f.scene_index]
            assert start <= f.timestamp <= end

    def test_zero_budget_plans_nothing(self):
        assert sm.plan_frames([(0, 10)], 0, 15) == []


# ---- real ffmpeg / PySceneDetect / OpenCV ---------------------------------------------------------------------


@pytest.fixture(scope="session")
def cuts_video(media_dir) -> Path:
    """15 s made of three very different 5 s pieces joined with hard cuts at 5 s and 10 s."""
    path = media_dir / "cuts.mp4"
    _ffmpeg(
        "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25:duration=5",
        "-f", "lavfi", "-i", "smptebars=size=320x240:rate=25:duration=5",
        "-f", "lavfi", "-i", "color=c=red:size=320x240:rate=25:duration=5",
        "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]", "-map", "[v]",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", str(path),
    )
    return path


@pytest.fixture(scope="session")
def still_video(media_dir) -> Path:
    path = media_dir / "still.mp4"
    _ffmpeg("-f", "lavfi", "-i", "testsrc=size=320x240:rate=25:duration=20", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(path))
    return path


@needs_ffmpeg
class TestRealDetection:
    async def proxy(self, source: Path, tmp_path: Path, duration: float) -> Path:
        out = tmp_path / "proxy.mp4"
        await sm.build_proxy(ffmpeg="ffmpeg", source=str(source), out_path=out, duration=duration, timeout_factor=2)
        return out

    async def test_finds_the_cuts_where_they_are(self, cuts_video, tmp_path):
        proxy = await self.proxy(cuts_video, tmp_path, 15)
        raw = await sm.detect_scenes_async(proxy, 27.0, 1.0)
        scenes = sm.normalize_scenes(raw, 15.0)
        assert len(scenes) == 3
        assert scenes[0][1] == pytest.approx(5.0, abs=0.3)
        assert scenes[1][1] == pytest.approx(10.0, abs=0.3)
        assert scenes[0][0] == 0.0 and scenes[-1][1] == 15.0

    async def test_a_video_with_no_cuts_is_one_scene(self, still_video, tmp_path):
        proxy = await self.proxy(still_video, tmp_path, 20)
        scenes = sm.normalize_scenes(await sm.detect_scenes_async(proxy, 27.0, 1.0), 20.0)
        assert scenes == [(0.0, 20.0)]

    async def test_the_proxy_is_small_and_low_frame_rate(self, cuts_video, tmp_path):
        from app.media.probe import probe_media

        proxy = await self.proxy(cuts_video, tmp_path, 15)
        info = await probe_media("ffprobe", str(proxy), 30)
        assert info["width"] == 320 and info["frameRate"] == sm.PROXY_FPS
        assert info["durationSeconds"] == pytest.approx(15.0, abs=0.4)  # timing is preserved, so cut times map straight back

    async def test_extracts_a_frame_at_the_requested_moment_and_measures_it(self, cuts_video, tmp_path):
        green = tmp_path / "f.jpg"
        await sm.extract_frame(ffmpeg="ffmpeg", source=str(cuts_video), timestamp=12.5, out_path=green, max_width=200)
        info = await sm.analyze_frame_async(green)
        assert info["width"] == 200 and info["height"] == 150  # scaled down, aspect kept
        assert info["faces"] == []
        # 12.5 s is inside the red piece: a flat colour, so very little detail.
        assert info["sharpness"] < 5

        detailed = tmp_path / "g.jpg"
        await sm.extract_frame(ffmpeg="ffmpeg", source=str(cuts_video), timestamp=2.5, out_path=detailed, max_width=320)
        assert (await sm.analyze_frame_async(detailed))["sharpness"] > 50  # the test pattern is full of edges

    async def test_never_upscales_a_small_frame(self, cuts_video, tmp_path):
        out = tmp_path / "s.jpg"
        await sm.extract_frame(ffmpeg="ffmpeg", source=str(cuts_video), timestamp=1, out_path=out, max_width=1280)
        assert (await sm.analyze_frame_async(out))["width"] == 320

    async def test_measures_exposure(self, media_dir, tmp_path):
        dark = tmp_path / "dark.jpg"
        _ffmpeg("-f", "lavfi", "-i", "color=c=black:size=160x120", "-frames:v", "1", str(dark))
        bright = tmp_path / "bright.jpg"
        _ffmpeg("-f", "lavfi", "-i", "color=c=white:size=160x120", "-frames:v", "1", str(bright))
        assert (await sm.analyze_frame_async(dark))["brightness"] < 10
        assert (await sm.analyze_frame_async(bright))["brightness"] > 245

    async def test_unreadable_image_is_a_retryable_error_not_a_crash(self, tmp_path):
        bad = tmp_path / "bad.jpg"
        bad.write_bytes(b"not a jpeg")
        with pytest.raises(JobError) as err:
            await sm.analyze_frame_async(bad)
        assert err.value.code == "FRAME_FAILED"

    async def test_corrupt_source_fails_permanently(self, corrupt_video, tmp_path):
        with pytest.raises(JobError) as err:
            await sm.build_proxy(ffmpeg="ffmpeg", source=str(corrupt_video), out_path=tmp_path / "p.mp4", duration=10, timeout_factor=2)
        assert err.value.retryable is False

    async def test_cancellation_stops_the_proxy_pass(self, cuts_video, tmp_path):
        with pytest.raises(JobCancelled):
            await sm.build_proxy(
                ffmpeg="ffmpeg", source=str(cuts_video), out_path=tmp_path / "p.mp4", duration=15, timeout_factor=2, is_cancelled=lambda: True
            )


@needs_ffmpeg
class TestRealFaces:
    """A real photograph with a real face, from scikit-image's bundled sample data (installed only for this test)."""

    @pytest.fixture(scope="class")
    def face_photo(self, tmp_path_factory) -> Path:
        skimage_data = pytest.importorskip("skimage.data", reason="scikit-image not installed; face check skipped")
        import cv2

        rgb = skimage_data.astronaut()
        path = tmp_path_factory.mktemp("faces") / "astronaut.jpg"
        cv2.imwrite(str(path), cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR))
        return path

    async def test_finds_the_face_in_a_real_photo(self, face_photo):
        info = await sm.analyze_frame_async(face_photo)
        assert len(info["faces"]) >= 1
        box = info["faces"][0]
        # The largest face is roughly in the upper-left quarter of this picture, and is a plausible size.
        assert 0.1 < box["x"] < 0.5 and 0.0 < box["y"] < 0.4
        assert 0.05 < box["w"] < 0.35 and 0.05 < box["h"] < 0.5
        assert box["x"] + box["w"] <= 1.0 and box["y"] + box["h"] <= 1.0

    async def test_reports_no_faces_for_a_test_pattern(self, cuts_video, tmp_path):
        out = tmp_path / "t.jpg"
        await sm.extract_frame(ffmpeg="ffmpeg", source=str(cuts_video), timestamp=2.5, out_path=out, max_width=320)
        assert (await sm.analyze_frame_async(out))["faces"] == []


# ---- the whole scene stage ---------------------------------------------------------------------------


@needs_ffmpeg
class TestHandleScenes:
    PAYLOAD = {"threshold": 27.0, "minSceneSeconds": 1.0, "maxFrames": 20, "sampleEverySeconds": 15.0, "frameMaxWidth": 320}

    def ctx(self, tmp_path, uploads: dict, cancelled=None):
        async def report(_p):
            return None

        async def frame_urls(count):
            return [{"index": i, "uploadUrl": f"https://s3.test/frame/{i}?sig=secret"} for i in range(count)]

        ctx = JobContext(settings=Settings(), workdir=tmp_path, report=report, frame_urls=frame_urls)
        if cancelled:
            ctx.cancelled = cancelled
        return ctx

    async def test_detects_scenes_extracts_frames_and_uploads_them(self, cuts_video, tmp_path, monkeypatch):
        uploads: dict[str, int] = {}

        async def fake_upload(url, path, content_type, attempts=3):
            uploads[url] = Path(path).stat().st_size
            assert content_type == "image/jpeg"
            return Path(path).stat().st_size

        monkeypatch.setattr("app.workers.handlers.upload_file", fake_upload)
        result = await handle_scenes(self.ctx(tmp_path, uploads), {**self.PAYLOAD, "inputUrl": str(cuts_video), "durationSeconds": 15.0})

        scenes, frames = result["scenes"], result["frames"]
        assert len(scenes) == 3 and scenes[0]["start"] == 0 and scenes[-1]["end"] == 15.0
        assert [f["index"] for f in frames] == list(range(len(frames)))
        for f in frames:
            s = scenes[f["sceneIndex"]]
            assert s["start"] <= f["timestamp"] <= s["end"]
            assert f["width"] == 320 and f["sizeBytes"] > 0
            assert uploads[f"https://s3.test/frame/{f['index']}?sig=secret"] == f["sizeBytes"]  # uploaded exactly what it reported
        assert len(uploads) == len(frames)
        assert not list(tmp_path.glob("frame-*.jpg")) and not (tmp_path / "proxy.mp4").exists()  # disk freed

    async def test_a_video_without_cuts_is_covered_by_samples(self, still_video, tmp_path, monkeypatch):
        async def fake_upload(url, path, content_type, attempts=3):
            return Path(path).stat().st_size

        monkeypatch.setattr("app.workers.handlers.upload_file", fake_upload)
        result = await handle_scenes(
            self.ctx(tmp_path, {}), {**self.PAYLOAD, "sampleEverySeconds": 5.0, "inputUrl": str(still_video), "durationSeconds": 20.0}
        )
        assert result["scenes"] == [{"start": 0.0, "end": 20.0}]
        assert len(result["frames"]) >= 3 and {f["kind"] for f in result["frames"]} == {"SCENE_KEY", "SAMPLE"}

    async def test_never_returns_more_frames_than_the_budget(self, cuts_video, tmp_path, monkeypatch):
        async def fake_upload(url, path, content_type, attempts=3):
            return 1

        monkeypatch.setattr("app.workers.handlers.upload_file", fake_upload)
        result = await handle_scenes(self.ctx(tmp_path, {}), {**self.PAYLOAD, "maxFrames": 2, "inputUrl": str(cuts_video), "durationSeconds": 15.0})
        assert len(result["frames"]) == 2

    async def test_stops_when_cancelled(self, cuts_video, tmp_path):
        import asyncio

        flag = asyncio.Event()
        flag.set()
        with pytest.raises(JobCancelled):
            await handle_scenes(self.ctx(tmp_path, {}, flag), {**self.PAYLOAD, "inputUrl": str(cuts_video), "durationSeconds": 15.0})

    async def test_a_damaged_video_fails_without_retrying(self, corrupt_video, tmp_path):
        with pytest.raises(JobError) as err:
            await handle_scenes(self.ctx(tmp_path, {}), {**self.PAYLOAD, "inputUrl": str(corrupt_video), "durationSeconds": 10.0})
        assert err.value.retryable is False

    async def test_refuses_to_run_without_a_way_to_upload(self, cuts_video, tmp_path):
        async def report(_p):
            return None

        with pytest.raises(JobError) as err:
            await handle_scenes(JobContext(settings=Settings(), workdir=tmp_path, report=report), {**self.PAYLOAD, "inputUrl": str(cuts_video), "durationSeconds": 15.0})
        assert err.value.code == "WORKER_MISCONFIGURED"
