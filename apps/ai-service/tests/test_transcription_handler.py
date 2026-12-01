"""The transcription stage handler, against fakes for the API, the provider and signed-URL storage."""

import json

import httpx
import pytest

from app.core.config import Settings
from app.media.errors import JobCancelled, JobError
from app.transcription.provider import Transcription, Word
from app.workers.client import JobApiClient
from app.workers.handlers import download_file, handle_transcription
from app.workers.runner import process_job
from tests.test_runner import FakeApi, JOB


class FakeProvider:
    name = "fake"
    model = "m1"

    def __init__(self, words_for=None, fail_on=None, delay=None):
        self.calls: list[tuple[str, float]] = []
        self.words_for = words_for or (lambda n: [Word("hello", 0.5, 1.0, 0.9, speaker="speaker_0")])
        self.fail_on = fail_on
        self.delay = delay

    async def transcribe(self, audio_path, duration_seconds):
        self.calls.append((audio_path.name, duration_seconds))
        if self.fail_on is not None and len(self.calls) == self.fail_on:
            raise JobError("PROVIDER_RATE_LIMITED", "busy", True)
        assert audio_path.exists() and audio_path.stat().st_size > 0  # the real file was downloaded first
        return Transcription(words=self.words_for(len(self.calls)), language="eng", language_probability=0.97, provider="fake", model="m1")


class FakeStorage:
    """Serves chunk bytes at signed-looking URLs."""

    def __init__(self):
        self.requested: list[str] = []

    def install(self, monkeypatch):
        real = httpx.AsyncClient

        def make(*a, **k):
            # Only clients created without their own transport (the download), not the API client's.
            if k.get("transport") is None:
                k["transport"] = httpx.MockTransport(self.handle)
            return real(*a, **k)

        monkeypatch.setattr("app.workers.handlers.httpx.AsyncClient", make)

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requested.append(str(request.url))
        if "expired" in str(request.url):
            return httpx.Response(403, text="expired")
        if "empty" in str(request.url):
            return httpx.Response(200, content=b"")
        return httpx.Response(200, content=b"fLaC" + b"\x00" * 100)


def chunk(i, done=False, start=0.0, dur=60.0, url=None):
    return {"index": i, "startSeconds": start, "durationSeconds": dur, "done": done, "downloadUrl": None if done else (url or f"https://s3.test/audio/{i}?sig=secret{i}")}


async def run_stage(api: FakeApi, provider, chunks, monkeypatch, storage=None):
    (storage or FakeStorage()).install(monkeypatch)
    api.start_response = {"action": "run", "attempt": 1, "input": {"chunks": chunks}}
    client = JobApiClient("http://api/internal/v1", "secret-token", transport=api.transport(), retries=2)
    try:
        return await process_job(
            JOB, stage="transcription", client=client, settings=Settings(HEARTBEAT_SECONDS=0.05), worker_id="w", transcriber=provider
        )
    finally:
        await client.aclose()


def chunk_calls(api: FakeApi):
    return [(n, b) for n, b in api.calls if n.isdigit()]


class ChunkApi(FakeApi):
    """FakeApi that also understands POST /jobs/:id/chunks/:index."""

    def __init__(self, *a, reject_chunk=None, **k):
        super().__init__(*a, **k)
        self.reject_chunk = reject_chunk

    def transport(self) -> httpx.MockTransport:
        base = super().transport()

        def handle(request: httpx.Request) -> httpx.Response:
            parts = request.url.path.rstrip("/").split("/")
            if len(parts) >= 3 and parts[-2] == "chunks":
                body = json.loads(request.content)
                self.calls.append((parts[-1], body))
                if self.reject_chunk == int(parts[-1]):
                    return httpx.Response(422, json={"error": {"code": "INVALID_TRANSCRIPT", "message": "bad words"}})
                return httpx.Response(200, json={"data": {"stored": True}})
            return base.handler(request)

        return httpx.MockTransport(handle)


async def test_transcribes_each_chunk_saves_it_and_completes(monkeypatch):
    api, provider = ChunkApi(), FakeProvider()
    outcome = await run_stage(api, provider, [chunk(0), chunk(1, start=56, dur=64)], monkeypatch)
    assert outcome == "completed"
    assert [c[0] for c in provider.calls] == ["chunk-0000.flac", "chunk-0001.flac"]
    saved = chunk_calls(api)
    assert [n for n, _ in saved] == ["0", "1"]
    body = saved[0][1]
    assert body["provider"] == "fake" and body["model"] == "m1" and body["languageCode"] == "eng"
    assert body["audioDurationSeconds"] == 60.0
    assert body["words"] == [{"t": "hello", "s": 0.5, "e": 1.0, "c": 0.9, "sp": "speaker_0"}]
    assert api.names()[-1] == "complete" and api.last("complete")["result"] == {}


async def test_times_are_sent_chunk_relative_and_the_offset_is_left_to_the_api(monkeypatch):
    api = ChunkApi()
    await run_stage(api, FakeProvider(), [chunk(0, start=1196.0, dur=1208.0)], monkeypatch)
    assert chunk_calls(api)[0][1]["words"][0]["s"] == 0.5  # not 1196.5


async def test_skips_chunks_already_transcribed_so_they_are_not_paid_for_twice(monkeypatch):
    api, provider, storage = ChunkApi(), FakeProvider(), FakeStorage()
    outcome = await run_stage(api, provider, [chunk(0, done=True), chunk(1), chunk(2, done=True)], monkeypatch, storage)
    assert outcome == "completed"
    assert [c[0] for c in provider.calls] == ["chunk-0001.flac"]
    assert [n for n, _ in chunk_calls(api)] == ["1"]
    assert len(storage.requested) == 1  # nothing was even downloaded for the finished chunks


async def test_event_words_are_marked(monkeypatch):
    api = ChunkApi()
    provider = FakeProvider(words_for=lambda n: [Word("(laughter)", 1, 2, 0.5, is_event=True)])
    await run_stage(api, provider, [chunk(0)], monkeypatch)
    assert chunk_calls(api)[0][1]["words"][0]["k"] == "e"


async def test_an_empty_transcript_is_saved_not_failed(monkeypatch):
    api = ChunkApi()
    outcome = await run_stage(api, FakeProvider(words_for=lambda n: []), [chunk(0)], monkeypatch)
    assert outcome == "completed"
    assert chunk_calls(api)[0][1]["words"] == []


async def test_a_provider_failure_is_reported_with_its_retry_flag_and_earlier_chunks_stay_saved(monkeypatch):
    api = ChunkApi()
    outcome = await run_stage(api, FakeProvider(fail_on=2), [chunk(0), chunk(1)], monkeypatch)
    assert outcome == "failed"
    assert [n for n, _ in chunk_calls(api)] == ["0"]  # chunk 0 was saved before chunk 1 failed
    assert api.last("fail")["code"] == "PROVIDER_RATE_LIMITED" and api.last("fail")["retryable"] is True
    assert "complete" not in api.names()


async def test_signed_urls_never_reach_the_api_in_error_text(monkeypatch):
    api = ChunkApi()
    outcome = await run_stage(api, FakeProvider(), [chunk(0, url="https://s3.test/expired?X-Amz-Signature=topsecret")], monkeypatch)
    assert outcome == "failed"
    sent = api.last("fail")
    assert sent["code"] == "DOWNLOAD_FAILED" and "topsecret" not in sent["message"]


async def test_an_empty_download_is_an_error_not_silence(monkeypatch):
    api = ChunkApi()
    outcome = await run_stage(api, FakeProvider(), [chunk(0, url="https://s3.test/empty")], monkeypatch)
    assert outcome == "failed" and api.last("fail")["code"] == "DOWNLOAD_FAILED"


async def test_a_chunk_the_api_rejects_fails_the_job_as_retryable(monkeypatch):
    api = ChunkApi(reject_chunk=0)
    outcome = await run_stage(api, FakeProvider(), [chunk(0)], monkeypatch)
    assert outcome == "failed"
    assert api.last("fail")["code"] == "TRANSCRIPT_REJECTED" and api.last("fail")["retryable"] is True


async def test_stops_between_chunks_when_cancelled(monkeypatch):
    api = ChunkApi(progress_ok=False)
    provider = FakeProvider()

    original = provider.transcribe

    async def slow(path, dur):
        import asyncio

        await asyncio.sleep(0.4)  # long enough for a heartbeat to learn about the cancellation
        return await original(path, dur)

    provider.transcribe = slow
    outcome = await run_stage(api, provider, [chunk(0), chunk(1), chunk(2)], monkeypatch)
    assert outcome == "cancelled"
    assert len(chunk_calls(api)) == 0  # nothing saved for a job nobody wants
    assert "complete" not in api.names() and "fail" not in api.names()


async def test_a_worker_without_a_provider_refuses_instead_of_inventing_a_transcript(monkeypatch):
    api = ChunkApi()
    outcome = await run_stage(api, None, [chunk(0)], monkeypatch)
    assert outcome == "failed" and api.last("fail")["code"] == "WORKER_MISCONFIGURED"


async def test_download_streams_to_disk_and_retries(tmp_path, monkeypatch):
    attempts = {"n": 0}

    def handle(request):
        attempts["n"] += 1
        return httpx.Response(503) if attempts["n"] < 3 else httpx.Response(200, content=b"x" * 5000)

    real = httpx.AsyncClient
    monkeypatch.setattr("app.workers.handlers.httpx.AsyncClient", lambda *a, **k: real(*a, **{**k, "transport": httpx.MockTransport(handle)}))
    monkeypatch.setattr("app.workers.handlers.asyncio.sleep", lambda _s: _noop())
    size = await download_file("https://s3.test/a", tmp_path / "a.flac")
    assert size == 5000 and (tmp_path / "a.flac").stat().st_size == 5000 and attempts["n"] == 3


async def _noop():
    return None


async def test_cancelled_job_error_type_is_exported():
    assert issubclass(JobCancelled, Exception)
    assert handle_transcription is not None
