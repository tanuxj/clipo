"""process_job against a fake API: every outcome must be reported exactly once and in the right way."""

import asyncio
import json

import httpx
import pytest

from app.core.config import Settings
from app.media.errors import JobCancelled, JobError
from app.workers.client import ApiUnavailable, JobApiClient
from app.workers.runner import process_job

JOB = "11111111-1111-4111-8111-111111111111"


class FakeApi:
    """Records every call the worker makes and answers from a script."""

    def __init__(self, start=None, progress_ok=True, complete_status=200, fail_status=200):
        self.calls: list[tuple[str, dict]] = []
        self.start_response = start if start is not None else {"action": "run", "attempt": 1, "input": {"x": 1}}
        self.progress_ok = progress_ok
        self.complete_status = complete_status
        self.fail_status = fail_status

    def transport(self) -> httpx.MockTransport:
        def handle(request: httpx.Request) -> httpx.Response:
            assert request.headers["authorization"] == "Bearer secret-token"
            name = request.url.path.rsplit("/", 1)[1]
            body = json.loads(request.content)
            self.calls.append((name, body))
            if name == "start":
                return httpx.Response(200, json={"data": self.start_response})
            if name == "progress":
                return httpx.Response(200, json={"data": {"continue": self.progress_ok}})
            status = self.complete_status if name == "complete" else self.fail_status
            if status == 409:
                return httpx.Response(409, json={"error": {"code": "JOB_NOT_ACTIVE", "message": "not active"}})
            return httpx.Response(status, json={"data": {"status": "completed"}})

        return httpx.MockTransport(handle)

    def names(self) -> list[str]:
        return [n for n, _ in self.calls]

    def last(self, name: str) -> dict:
        return [b for n, b in self.calls if n == name][-1]


def settings(**kw) -> Settings:
    return Settings(HEARTBEAT_SECONDS=kw.pop("heartbeat", 0.05), **kw)


async def run(api: FakeApi, handler, **kw) -> str:
    client = JobApiClient("http://api/internal/v1", "secret-token", transport=api.transport(), retries=kw.pop("retries", 2))
    try:
        return await process_job(JOB, stage="metadata", client=client, settings=settings(), worker_id="w-test", handler=handler)
    finally:
        await client.aclose()


async def test_success_reports_the_result_once():
    api = FakeApi()

    async def handler(ctx, payload):
        assert payload == {"x": 1}
        return {"ok": True}

    assert await run(api, handler) == "completed"
    assert api.names() == ["start", "complete"]
    assert api.last("complete") == {"workerId": "w-test", "attempt": 1, "result": {"ok": True}}


@pytest.mark.parametrize("reason", ["in_progress", "completed", "cancelled", "superseded"])
async def test_skips_without_running_or_reporting(reason):
    api = FakeApi(start={"action": "skip", "reason": reason})
    called = []

    async def handler(ctx, payload):
        called.append(1)
        return {}

    assert await run(api, handler) == "skipped"
    assert called == [] and api.names() == ["start"]


async def test_a_job_error_is_reported_with_its_retry_flag():
    api = FakeApi()

    async def handler(ctx, payload):
        raise JobError("CORRUPT_MEDIA", "bad file", False)

    assert await run(api, handler) == "failed"
    assert api.names() == ["start", "fail"]
    assert api.last("fail") == {"workerId": "w-test", "attempt": 1, "code": "CORRUPT_MEDIA", "message": "bad file", "retryable": False}


async def test_an_unexpected_exception_fails_the_job_as_retryable_without_crashing_the_worker():
    api = FakeApi()

    async def handler(ctx, payload):
        raise RuntimeError("bug at https://s3.example/x?X-Amz-Signature=topsecret")

    assert await run(api, handler) == "failed"
    sent = api.last("fail")
    assert sent["code"] == "WORKER_ERROR" and sent["retryable"] is True
    assert "topsecret" not in sent["message"]


async def test_heartbeats_flow_while_a_handler_is_busy():
    api = FakeApi()

    async def handler(ctx, payload):
        await ctx.report(30)
        await asyncio.sleep(0.3)
        return {}

    assert await run(api, handler) == "completed"
    assert api.names().count("progress") >= 2
    assert all(b["attempt"] == 1 and b["workerId"] == "w-test" for n, b in api.calls if n == "progress")


async def test_progress_never_goes_backwards_and_stays_in_range():
    api = FakeApi()

    async def handler(ctx, payload):
        await ctx.report(40)
        await ctx.report(10)
        await asyncio.sleep(0.2)
        return {}

    await run(api, handler)
    values = [b["progress"] for n, b in api.calls if n == "progress"]
    assert values and values == sorted(values) and all(0 <= v <= 100 for v in values)


async def test_stops_when_the_api_says_the_job_was_cancelled():
    api = FakeApi(progress_ok=False)
    saw_cancel = asyncio.Event()

    async def handler(ctx, payload):
        for _ in range(100):
            if ctx.cancelled.is_set():
                saw_cancel.set()
                ctx.check_cancelled()
            await asyncio.sleep(0.02)
        return {"never": True}

    assert await run(api, handler) == "cancelled"
    assert saw_cancel.is_set()
    assert "complete" not in api.names() and "fail" not in api.names()  # the API already knows


async def test_a_result_that_arrives_after_cancellation_is_discarded():
    api = FakeApi(progress_ok=False)

    async def handler(ctx, payload):
        await asyncio.sleep(0.3)  # finishes without noticing; heartbeat learned of the cancel meanwhile
        return {"late": True}

    assert await run(api, handler) == "cancelled"
    assert "complete" not in api.names()


async def test_a_conflict_on_complete_means_we_were_replaced():
    api = FakeApi(complete_status=409)

    async def handler(ctx, payload):
        return {}

    assert await run(api, handler) == "cancelled"


async def test_a_conflict_on_fail_is_also_accepted():
    api = FakeApi(fail_status=409)

    async def handler(ctx, payload):
        raise JobError("X", "y", True)

    assert await run(api, handler) == "cancelled"


async def test_handler_cancellation_is_not_reported_as_a_failure():
    api = FakeApi()

    async def handler(ctx, payload):
        raise JobCancelled()

    assert await run(api, handler) == "cancelled"
    assert api.names() == ["start"]


async def test_api_outage_while_reporting_leaves_the_message_for_redelivery():
    calls = {"n": 0}

    def handle(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        if request.url.path.endswith("/start"):
            return httpx.Response(200, json={"data": {"action": "run", "attempt": 1, "input": {}}})
        if request.url.path.endswith("/progress"):
            return httpx.Response(200, json={"data": {"continue": True}})
        return httpx.Response(503, text="down")

    client = JobApiClient("http://api/internal/v1", "secret-token", transport=httpx.MockTransport(handle), retries=2)

    async def handler(ctx, payload):
        return {}

    with pytest.raises(ApiUnavailable):
        await process_job(JOB, stage="metadata", client=client, settings=settings(), worker_id="w", handler=handler)
    await client.aclose()


async def test_workdir_is_removed_after_the_job():
    api = FakeApi()
    seen = {}

    async def handler(ctx, payload):
        (ctx.workdir / "scratch.bin").write_bytes(b"x" * 100)
        seen["dir"] = ctx.workdir
        return {}

    await run(api, handler)
    assert not seen["dir"].exists()


async def test_workdir_is_removed_even_when_the_job_fails():
    api = FakeApi()
    seen = {}

    async def handler(ctx, payload):
        seen["dir"] = ctx.workdir
        raise JobError("X", "y", False)

    await run(api, handler)
    assert not seen["dir"].exists()


def test_client_refuses_to_start_without_a_token():
    with pytest.raises(ValueError):
        JobApiClient("http://api", "")


async def test_client_retries_transient_errors_then_succeeds():
    attempts = {"n": 0}

    def handle(request: httpx.Request) -> httpx.Response:
        attempts["n"] += 1
        if attempts["n"] < 3:
            return httpx.Response(502, text="bad gateway")
        return httpx.Response(200, json={"data": {"action": "skip", "reason": "x"}})

    client = JobApiClient("http://api", "t", transport=httpx.MockTransport(handle), retries=3)
    assert (await client.start(JOB, "w"))["action"] == "skip"
    assert attempts["n"] == 3
    await client.aclose()


async def test_client_does_not_retry_client_errors():
    attempts = {"n": 0}

    def handle(request: httpx.Request) -> httpx.Response:
        attempts["n"] += 1
        return httpx.Response(401, json={"error": {"code": "UNAUTHORIZED", "message": "no"}})

    client = JobApiClient("http://api", "t", transport=httpx.MockTransport(handle), retries=3)
    from app.workers.client import ApiError

    with pytest.raises(ApiError):
        await client.start(JOB, "w")
    assert attempts["n"] == 1
    await client.aclose()


async def test_flat_progress_still_polls_so_a_cancel_is_noticed_quickly(monkeypatch):
    monkeypatch.setattr("app.workers.runner.PROGRESS_MIN_INTERVAL", 0.02)
    monkeypatch.setattr("app.workers.runner.PROGRESS_MAX_INTERVAL", 0.05)
    api = FakeApi(progress_ok=False)
    noticed = asyncio.Event()

    async def handler(ctx, payload):
        for _ in range(200):  # many tiny steps that never move progress by 1%
            await ctx.report(5)
            if ctx.cancelled.is_set():
                noticed.set()
                ctx.check_cancelled()
            await asyncio.sleep(0.01)
        return {}

    s = Settings(HEARTBEAT_SECONDS=60)  # heartbeat is too slow to be the thing that notices
    client = JobApiClient("http://api/internal/v1", "secret-token", transport=api.transport(), retries=1)
    outcome = await process_job(JOB, stage="metadata", client=client, settings=s, worker_id="w", handler=handler)
    await client.aclose()
    assert outcome == "cancelled" and noticed.is_set()
