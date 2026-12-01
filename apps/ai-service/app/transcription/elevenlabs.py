"""ElevenLabs Scribe speech-to-text (POST /v1/speech-to-text).

Request and response shapes follow ElevenLabs' API reference. Two things the reference does not state, handled
defensively rather than assumed: how a 429 is signalled beyond the status code, and a maximum audio duration
(chunks are bounded by AUDIO_CHUNK_SECONDS, so each call is modest).
"""

import asyncio
import math
from pathlib import Path
from typing import Any, Optional

import httpx
import structlog

from app.media.errors import JobError, scrub
from app.transcription.provider import Transcription, Word

log = structlog.get_logger()

PROVIDER = "elevenlabs"
MAX_RETRY_AFTER = 60.0


def normalize(data: dict) -> Transcription:
    """Turns Scribe's JSON into words. Never invents data: a word without usable times is dropped, not guessed."""
    raw_words = data.get("words")
    if not isinstance(raw_words, list):
        raise JobError("PROVIDER_BAD_RESPONSE", "The speech service returned an unreadable result. Retrying.", True)

    words: list[Word] = []
    for item in raw_words:
        if not isinstance(item, dict):
            continue
        kind = item.get("type")
        if kind not in ("word", "audio_event"):  # "spacing" entries carry no speech
            continue
        text = item.get("text")
        start, end = item.get("start"), item.get("end")
        if not isinstance(text, str) or not text.strip():
            continue
        if not _finite(start) or not _finite(end) or end < start or start < 0:
            continue  # no fabricated timestamps
        logprob = item.get("logprob")
        confidence: Optional[float] = None
        if _finite(logprob) and logprob <= 0:
            confidence = round(min(1.0, max(0.0, math.exp(logprob))), 4)
        speaker = item.get("speaker_id")
        words.append(
            Word(
                text=text.strip(),
                start=float(start),
                end=float(end),
                confidence=confidence,
                is_event=kind == "audio_event",
                speaker=speaker if isinstance(speaker, str) and speaker else None,
            )
        )

    prob = data.get("language_probability")
    code = data.get("language_code")
    return Transcription(
        words=words,
        language=code if isinstance(code, str) and code else None,
        language_probability=float(prob) if _finite(prob) and 0 <= prob <= 1 else None,
        provider=PROVIDER,
    )


def _finite(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


class ElevenLabsProvider:
    name = PROVIDER

    def __init__(
        self,
        api_key: str,
        *,
        model: str = "scribe_v2",
        base_url: str = "https://api.elevenlabs.io",
        timeout: float = 600.0,
        attempts: int = 3,
        transport: Optional[httpx.AsyncBaseTransport] = None,
        sleep=asyncio.sleep,
    ):
        if not api_key:
            raise ValueError("ELEVENLABS_API_KEY is not set")
        self.model = model
        self._attempts = attempts
        self._sleep = sleep
        self._http = httpx.AsyncClient(
            base_url=base_url.rstrip("/"),
            headers={"xi-api-key": api_key},
            timeout=httpx.Timeout(timeout, connect=15.0),
            transport=transport,
        )

    async def aclose(self) -> None:
        await self._http.aclose()

    async def transcribe(self, audio_path: Path, duration_seconds: float) -> Transcription:
        # Rate limits and brief provider trouble are retried in place, so one blip does not cost a whole job attempt.
        last: Optional[JobError] = None
        for attempt in range(self._attempts):
            try:
                result = await self._once(audio_path)
                result.model = self.model
                return result
            except _Retry as retry:
                last = retry.error
                if attempt + 1 < self._attempts:
                    await self._sleep(retry.delay)
        assert last is not None
        raise last

    async def _once(self, audio_path: Path) -> Transcription:
        # The file is sent as one multipart upload; chunks are bounded, so reading it into memory is fine.
        data = {
            "model_id": self.model,
            "diarize": "true",
            "timestamps_granularity": "word",
            "tag_audio_events": "false",
        }
        files = {"file": (audio_path.name, audio_path.read_bytes(), "audio/flac")}
        try:
            res = await self._http.post("/v1/speech-to-text", data=data, files=files)
        except httpx.TimeoutException as exc:
            raise _Retry(JobError("PROVIDER_TIMEOUT", "The speech service took too long to answer. Retrying.", True), 5.0) from exc
        except httpx.TransportError as exc:
            raise _Retry(JobError("PROVIDER_UNREACHABLE", "The speech service could not be reached. Retrying.", True), 3.0) from exc

        code = res.status_code
        if code == 200:
            try:
                body = res.json()
            except ValueError as exc:
                raise _Retry(JobError("PROVIDER_BAD_RESPONSE", "The speech service returned an unreadable result. Retrying.", True), 2.0) from exc
            if not isinstance(body, dict):
                raise JobError("PROVIDER_BAD_RESPONSE", "The speech service returned an unreadable result.", True)
            return normalize(body)

        # Messages below are about OUR situation, never the vendor's raw text (it can echo request data).
        if code == 429:
            raise _Retry(
                JobError("PROVIDER_RATE_LIMITED", "The speech service is busy. Retrying.", True),
                _retry_after(res),
            )
        if code >= 500:
            raise _Retry(JobError("PROVIDER_UNAVAILABLE", "The speech service is temporarily unavailable. Retrying.", True), 5.0)
        if code in (401, 403):
            log.error("speech provider rejected our credentials", status=code)
            raise JobError("PROVIDER_AUTH", "Transcription is not available right now. Our team has been notified.", False)
        if code == 402:
            log.error("speech provider account is out of credit", status=code)
            raise JobError("PROVIDER_QUOTA", "Transcription is not available right now. Our team has been notified.", False)
        if code in (400, 413, 415, 422):
            log.warning("speech provider rejected the audio", status=code, detail=scrub(res.text, 200))
            raise JobError("PROVIDER_REJECTED", "The speech service could not process this audio.", False)
        raise JobError("PROVIDER_ERROR", f"The speech service returned an unexpected error ({code}). Retrying.", True)


class _Retry(Exception):
    def __init__(self, error: JobError, delay: float):
        super().__init__(error.message)
        self.error = error
        self.delay = delay


def _retry_after(res: httpx.Response) -> float:
    try:
        return min(MAX_RETRY_AFTER, max(1.0, float(res.headers.get("retry-after", ""))))
    except ValueError:
        return 5.0
