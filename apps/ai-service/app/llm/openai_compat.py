"""A text provider for any OpenAI-compatible chat-completions API (OpenAI, OpenRouter, Gemini's compatibility endpoint, ...).

Request shape follows the public chat-completions format. Which model and endpoint are used is configuration; nothing here
depends on a vendor. Nothing in this file has run against a real vendor: it is verified against a stand-in only.
"""

import asyncio
from typing import Any, Optional

import httpx
import structlog

from app.llm.provider import AnswerRejected
from app.media.errors import JobError, scrub
from app.vision.openai_compat import _Retry, _retry_after, extract_json
from app.vision.provider import AnalysisRejected

log = structlog.get_logger()

PROVIDER = "openai-compatible"


class OpenAICompatibleLLM:
    name = PROVIDER

    def __init__(
        self,
        api_key: str,
        *,
        model: str,
        base_url: str = "https://api.openai.com/v1",
        timeout: float = 180.0,
        max_tokens: int = 4000,
        attempts: int = 3,
        transport: Optional[httpx.AsyncBaseTransport] = None,
        sleep=asyncio.sleep,
    ):
        if not api_key:
            raise ValueError("LLM_API_KEY is not set")
        if not model:
            raise ValueError("LLM_MODEL is not set")
        self.model = model
        self._max_tokens = max_tokens
        self._attempts = attempts
        self._sleep = sleep
        self._http = httpx.AsyncClient(
            base_url=base_url.rstrip("/"),
            headers={"Authorization": f"Bearer {api_key}"},
            timeout=httpx.Timeout(timeout, connect=15.0),
            transport=transport,
        )

    async def aclose(self) -> None:
        await self._http.aclose()

    async def complete_json(self, system: str, user: str) -> dict:
        body = {
            "model": self.model,
            "temperature": 0,
            "max_tokens": self._max_tokens,
            "response_format": {"type": "json_object"},
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
        }
        last: Optional[JobError] = None
        for attempt in range(self._attempts):
            try:
                content = await self._once(body)
            except _Retry as retry:
                last = retry.error
                if attempt + 1 < self._attempts:
                    await self._sleep(retry.delay)
                continue
            try:
                return extract_json(content)
            except AnalysisRejected as exc:  # same condition, named for this module's callers
                raise AnswerRejected(exc.reason) from exc
        assert last is not None
        raise last

    async def _once(self, body: dict) -> Any:
        try:
            res = await self._http.post("/chat/completions", json=body)
        except httpx.TimeoutException as exc:
            raise _Retry(JobError("PROVIDER_TIMEOUT", "The highlight model took too long to answer. Retrying.", True), 5.0) from exc
        except httpx.TransportError as exc:
            raise _Retry(JobError("PROVIDER_UNREACHABLE", "The highlight model could not be reached. Retrying.", True), 3.0) from exc

        code = res.status_code
        if code == 200:
            try:
                payload = res.json()
                return payload["choices"][0]["message"]["content"]
            except (ValueError, KeyError, IndexError, TypeError) as exc:
                raise _Retry(JobError("PROVIDER_BAD_RESPONSE", "The highlight model returned an unreadable result. Retrying.", True), 2.0) from exc

        # Messages describe OUR situation; the vendor's own text can echo the prompt (the transcript), so it only goes to logs.
        if code == 429:
            raise _Retry(JobError("PROVIDER_RATE_LIMITED", "The highlight model is busy. Retrying.", True), _retry_after(res))
        if code >= 500:
            raise _Retry(JobError("PROVIDER_UNAVAILABLE", "The highlight model is temporarily unavailable. Retrying.", True), 5.0)
        if code in (401, 402, 403):
            log.error("llm provider rejected our account", status=code)
            raise JobError("PROVIDER_AUTH", "Highlight detection is not available right now. Our team has been notified.", False)
        if code in (400, 404, 413, 415, 422):
            log.warning("llm provider rejected this request", status=code, detail=scrub(res.text, 200))
            raise AnswerRejected(f"the highlight model refused this section (HTTP {code})")
        raise JobError("PROVIDER_ERROR", f"The highlight model returned an unexpected error ({code}). Retrying.", True)
