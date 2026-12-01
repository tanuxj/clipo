import json
from pathlib import Path

import httpx
import pytest

from app.media.errors import JobError
from app.transcription.elevenlabs import ElevenLabsProvider, normalize

SAMPLE = {
    "language_code": "eng",
    "language_probability": 0.98,
    "text": "Hello world. (laughter)",
    "words": [
        {"text": "Hello", "start": 0.1, "end": 0.5, "type": "word", "logprob": -0.1, "speaker_id": "speaker_0"},
        {"text": " ", "start": 0.5, "end": 0.6, "type": "spacing", "logprob": 0},
        {"text": "world.", "start": 0.6, "end": 1.1, "type": "word", "logprob": 0.0, "speaker_id": "speaker_1"},
        {"text": "(laughter)", "start": 1.2, "end": 2.0, "type": "audio_event", "logprob": -0.7},
    ],
}


@pytest.fixture
def audio(tmp_path) -> Path:
    path = tmp_path / "chunk-0000.flac"
    path.write_bytes(b"fLaC" + b"\x00" * 64)
    return path


def provider(handler, **kw) -> ElevenLabsProvider:
    async def no_sleep(_delay):
        return None

    return ElevenLabsProvider("xi-secret", transport=httpx.MockTransport(handler), sleep=no_sleep, **kw)


class TestNormalize:
    def test_keeps_words_and_events_and_drops_spacing(self):
        t = normalize(SAMPLE)
        assert [(w.text, w.is_event) for w in t.words] == [("Hello", False), ("world.", False), ("(laughter)", True)]
        assert t.language == "eng" and t.language_probability == 0.98

    def test_confidence_comes_from_logprob_and_is_a_probability(self):
        words = normalize(SAMPLE).words
        assert words[0].confidence == pytest.approx(0.9048, abs=1e-3)
        assert words[1].confidence == 1.0
        assert all(0 <= w.confidence <= 1 for w in words)

    def test_keeps_speaker_ids(self):
        assert [w.speaker for w in normalize(SAMPLE).words] == ["speaker_0", "speaker_1", None]

    @pytest.mark.parametrize(
        "bad",
        [
            {"text": "x", "start": None, "end": 1, "type": "word", "logprob": 0},
            {"text": "x", "start": 1, "end": None, "type": "word", "logprob": 0},
            {"text": "x", "start": 2, "end": 1, "type": "word", "logprob": 0},
            {"text": "x", "start": -1, "end": 1, "type": "word", "logprob": 0},
            {"text": "x", "start": float("nan"), "end": 1, "type": "word", "logprob": 0},
            {"text": "   ", "start": 0, "end": 1, "type": "word", "logprob": 0},
            {"text": "x", "start": "0", "end": 1, "type": "word", "logprob": 0},
            {"text": "x", "start": 0, "end": 1, "type": "mystery", "logprob": 0},
            "not a dict",
        ],
    )
    def test_drops_words_without_usable_timestamps_instead_of_inventing_them(self, bad):
        assert normalize({"words": [bad]}).words == []

    def test_missing_logprob_means_unknown_confidence(self):
        w = normalize({"words": [{"text": "x", "start": 0, "end": 1, "type": "word"}]}).words[0]
        assert w.confidence is None

    def test_a_result_with_no_speech_is_valid(self):
        t = normalize({"language_code": "eng", "language_probability": 0.4, "text": "", "words": []})
        assert t.words == [] and t.language == "eng"

    def test_rejects_a_response_without_a_words_list(self):
        for body in ({}, {"words": None}, {"words": "x"}, {"text": "hi"}):
            with pytest.raises(JobError) as err:
                normalize(body)
            assert err.value.code == "PROVIDER_BAD_RESPONSE" and err.value.retryable is True

    def test_ignores_an_implausible_language_probability(self):
        assert normalize({"words": [], "language_probability": 7}).language_probability is None


class TestRequest:
    async def test_sends_the_documented_request(self, audio):
        seen = {}

        def handler(request: httpx.Request) -> httpx.Response:
            seen["url"] = str(request.url)
            seen["key"] = request.headers.get("xi-api-key")
            seen["type"] = request.headers.get("content-type", "")
            seen["body"] = request.content
            return httpx.Response(200, json=SAMPLE)

        p = provider(handler, model="scribe_v2", base_url="https://api.elevenlabs.io")
        t = await p.transcribe(audio, 12.5)
        assert seen["url"] == "https://api.elevenlabs.io/v1/speech-to-text"
        assert seen["key"] == "xi-secret"
        assert seen["type"].startswith("multipart/form-data")
        body = seen["body"]
        for field in (b'name="model_id"', b"scribe_v2", b'name="diarize"', b'name="timestamps_granularity"', b"word", b'name="file"', b"fLaC"):
            assert field in body
        assert b'name="tag_audio_events"' in body
        assert (t.provider, t.model) == ("elevenlabs", "scribe_v2")

    async def test_can_be_pointed_at_another_base_url(self, audio):
        seen = []
        p = provider(lambda r: (seen.append(str(r.url)), httpx.Response(200, json=SAMPLE))[1], base_url="http://stub:9999/")
        await p.transcribe(audio, 5)
        assert seen == ["http://stub:9999/v1/speech-to-text"]

    def test_requires_a_key(self):
        with pytest.raises(ValueError):
            ElevenLabsProvider("")


class TestErrors:
    async def run(self, audio, responses, **kw):
        queue = list(responses)
        calls = {"n": 0}

        def handler(request: httpx.Request) -> httpx.Response:
            calls["n"] += 1
            item = queue.pop(0) if len(queue) > 1 else queue[0]
            if isinstance(item, Exception):
                raise item
            return item

        p = provider(handler, **kw)
        try:
            return await p.transcribe(audio, 5), calls["n"]
        except JobError as err:
            return err, calls["n"]

    async def test_rate_limit_is_retried_in_place_honouring_retry_after(self, audio):
        delays = []

        async def record(delay):
            delays.append(delay)

        queue = [httpx.Response(429, headers={"retry-after": "7"}), httpx.Response(200, json=SAMPLE)]
        p = ElevenLabsProvider("k", transport=httpx.MockTransport(lambda r: queue.pop(0)), sleep=record)
        t = await p.transcribe(audio, 5)
        assert len(t.words) == 3 and delays == [7.0]

    async def test_retry_after_is_capped(self, audio):
        delays = []

        async def record(delay):
            delays.append(delay)

        queue = [httpx.Response(429, headers={"retry-after": "9999"}), httpx.Response(200, json=SAMPLE)]
        await ElevenLabsProvider("k", transport=httpx.MockTransport(lambda r: queue.pop(0)), sleep=record).transcribe(audio, 5)
        assert delays == [60.0]

    async def test_persistent_rate_limit_becomes_a_retryable_job_error_after_bounded_attempts(self, audio):
        err, calls = await self.run(audio, [httpx.Response(429)], attempts=3)
        assert isinstance(err, JobError) and err.code == "PROVIDER_RATE_LIMITED" and err.retryable is True
        assert calls == 3

    async def test_server_errors_are_retried_then_succeed(self, audio):
        t, calls = await self.run(audio, [httpx.Response(503), httpx.Response(200, json=SAMPLE)])
        assert len(t.words) == 3 and calls == 2

    async def test_network_failure_is_retryable(self, audio):
        err, calls = await self.run(audio, [httpx.ConnectError("down")], attempts=2)
        assert err.code == "PROVIDER_UNREACHABLE" and err.retryable is True and calls == 2

    async def test_timeout_is_retryable(self, audio):
        err, _ = await self.run(audio, [httpx.ReadTimeout("slow")], attempts=1)
        assert err.code == "PROVIDER_TIMEOUT" and err.retryable is True

    @pytest.mark.parametrize("status,code", [(401, "PROVIDER_AUTH"), (403, "PROVIDER_AUTH"), (402, "PROVIDER_QUOTA")])
    async def test_account_problems_fail_at_once_and_do_not_expose_vendor_details(self, audio, status, code):
        err, calls = await self.run(audio, [httpx.Response(status, json={"detail": {"message": "key sk-live-123 invalid"}})])
        assert err.code == code and err.retryable is False and calls == 1
        assert "sk-live" not in err.message and "elevenlabs" not in err.message.lower()

    @pytest.mark.parametrize("status", [400, 413, 415, 422])
    async def test_bad_audio_is_not_retried(self, audio, status):
        err, calls = await self.run(audio, [httpx.Response(status, text="no")])
        assert err.code == "PROVIDER_REJECTED" and err.retryable is False and calls == 1

    async def test_malformed_json_is_retried(self, audio):
        t, calls = await self.run(audio, [httpx.Response(200, text="<html>oops</html>"), httpx.Response(200, json=SAMPLE)])
        assert len(t.words) == 3 and calls == 2

    async def test_a_json_array_is_not_a_transcript(self, audio):
        err, _ = await self.run(audio, [httpx.Response(200, json=[1, 2])])
        assert err.code == "PROVIDER_BAD_RESPONSE"

    async def test_unknown_status_is_retryable_by_the_job(self, audio):
        err, _ = await self.run(audio, [httpx.Response(418)])
        assert err.code == "PROVIDER_ERROR" and err.retryable is True


def test_response_fixture_round_trips_through_json():
    assert normalize(json.loads(json.dumps(SAMPLE))).words[0].text == "Hello"
