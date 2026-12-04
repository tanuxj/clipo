"""Client for the API's worker protocol (/internal/v1/jobs). Workers never touch the database."""

import asyncio
from typing import Any, Optional

import httpx
import structlog

log = structlog.get_logger()


class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(f"{status} {code}: {message}")
        self.status = status
        self.code = code


class JobNotActive(ApiError):
    """409 JOB_NOT_ACTIVE: another worker took the job, or it was cancelled. Our result is no longer wanted."""


class ApiUnavailable(Exception):
    """The API could not be reached after retries. The job message is left to be redelivered."""


RETRY_STATUSES = {502, 503, 504}


class JobApiClient:
    def __init__(self, base_url: str, token: str, *, transport: Optional[httpx.AsyncBaseTransport] = None, retries: int = 3, prefix: str = "jobs"):
        if not token:
            raise ValueError("INTERNAL_API_TOKEN is not set; the worker cannot authenticate to the API")
        self._http = httpx.AsyncClient(
            base_url=base_url.rstrip("/"),
            headers={"Authorization": f"Bearer {token}"},
            timeout=httpx.Timeout(30.0, connect=10.0),
            transport=transport,
        )
        self._retries = retries
        # Pipeline stages talk to /jobs; the render stage talks to /renders (same shape, a separate surface).
        self._prefix = prefix

    async def aclose(self) -> None:
        await self._http.aclose()

    async def _post(self, path: str, body: dict[str, Any]) -> Any:
        last: Optional[Exception] = None
        for attempt in range(self._retries):
            try:
                res = await self._http.post(path, json=body)
            except (httpx.TransportError, httpx.TimeoutException) as exc:
                last = exc
            else:
                if res.status_code < 400:
                    return res.json()["data"]
                if res.status_code not in RETRY_STATUSES and res.status_code < 500:
                    detail = {}
                    try:
                        detail = res.json().get("error", {})
                    except ValueError:
                        pass
                    code = detail.get("code", "ERROR")
                    cls = JobNotActive if (res.status_code == 409 and code == "JOB_NOT_ACTIVE") else ApiError
                    raise cls(res.status_code, code, detail.get("message", res.text[:200]))
                last = ApiError(res.status_code, "SERVER_ERROR", res.text[:200])
            if attempt + 1 < self._retries:
                await asyncio.sleep(min(0.5 * 2**attempt, 4.0))
        raise ApiUnavailable(str(last))

    async def start(self, job_id: str, worker_id: str) -> dict:
        return await self._post(f"/{self._prefix}/{job_id}/start", {"workerId": worker_id})

    async def progress(self, job_id: str, worker_id: str, attempt: int, percent: float) -> bool:
        """Heartbeat. Returns False when the worker must stop."""
        data = await self._post(
            f"/{self._prefix}/{job_id}/progress",
            {"workerId": worker_id, "attempt": attempt, "progress": max(0.0, min(100.0, percent))},
        )
        return bool(data.get("continue"))

    async def frame_urls(self, job_id: str, worker_id: str, attempt: int, count: int) -> list[dict]:
        """Signed upload URLs for frames 0..count-1, asked for once the worker knows how many frames it kept."""
        data = await self._post(f"/{self._prefix}/{job_id}/frame-urls", {"workerId": worker_id, "attempt": attempt, "count": count})
        return data["urls"]

    async def submit_analysis(self, job_id: str, worker_id: str, attempt: int, frame_id: str, body: dict) -> dict:
        """Stores one frame's validated analysis (or its failure) now, so a retry does not pay a model twice for it."""
        return await self._post(f"/{self._prefix}/{job_id}/frames/{frame_id}/analysis", {"workerId": worker_id, "attempt": attempt, **body})

    async def submit_window(self, job_id: str, worker_id: str, attempt: int, index: int, body: dict) -> dict:
        """Stores one transcript window's proposals now, so a retry does not pay a language model twice for it."""
        return await self._post(f"/{self._prefix}/{job_id}/windows/{index}", {"workerId": worker_id, "attempt": attempt, **body})

    async def submit_chunk(self, job_id: str, worker_id: str, attempt: int, index: int, body: dict) -> dict:
        """Stores one transcribed chunk now, so a retry of the job does not pay for it again."""
        return await self._post(f"/{self._prefix}/{job_id}/chunks/{index}", {"workerId": worker_id, "attempt": attempt, **body})

    async def complete(self, job_id: str, worker_id: str, attempt: int, result: dict) -> dict:
        return await self._post(f"/{self._prefix}/{job_id}/complete", {"workerId": worker_id, "attempt": attempt, "result": result})

    async def fail(self, job_id: str, worker_id: str, attempt: int, code: str, message: str, retryable: bool) -> dict:
        return await self._post(
            f"/{self._prefix}/{job_id}/fail",
            {"workerId": worker_id, "attempt": attempt, "code": code, "message": message[:2000], "retryable": retryable},
        )
