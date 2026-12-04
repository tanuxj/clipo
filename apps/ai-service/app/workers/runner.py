"""Runs jobs from RabbitMQ.

One process handles one stage (spec section 15: do not use one generic worker). A message only says
"look at job X": whether to run it, and what it needs, comes from the API, so a duplicate or stale
message is harmless. A message is acknowledged only after the outcome was reported to the API.
"""

import asyncio
import contextlib
import json
import os
import signal
import socket
import tempfile
import time
import uuid
from pathlib import Path
from typing import Optional

import structlog

from app.core.config import Settings
from app.media.errors import JobCancelled, JobError, scrub
from app.llm.provider import LLMProvider
from app.transcription.provider import TranscriptionProvider
from app.vision.provider import VisionProvider
from app.workers.client import ApiUnavailable, JobApiClient, JobNotActive
from app.workers.handlers import HANDLERS, Handler, JobContext

log = structlog.get_logger()

PROGRESS_MIN_INTERVAL = 2.0  # never more often than this
PROGRESS_MAX_INTERVAL = 3.0  # but at least this often while a handler keeps reporting


def make_worker_id(stage: str) -> str:
    return f"{stage}-{socket.gethostname()}-{os.getpid()}-{uuid.uuid4().hex[:6]}"


async def process_job(
    job_id: str,
    *,
    stage: str,
    client: JobApiClient,
    settings: Settings,
    worker_id: str,
    handler: Optional[Handler] = None,
    transcriber: Optional[TranscriptionProvider] = None,
    vision: Optional[VisionProvider] = None,
    llm: Optional[LLMProvider] = None,
) -> str:
    """Runs one job end to end and returns what happened: skipped, completed, failed or cancelled.

    Raises ApiUnavailable only when the outcome could not be reported, so the caller leaves the message unacknowledged.
    """
    handler = handler or HANDLERS[stage]
    started = await client.start(job_id, worker_id)
    if started.get("action") != "run":
        log.info("job skipped", job_id=job_id, reason=started.get("reason"))
        return "skipped"

    attempt = int(started["attempt"])
    logger = log.bind(job_id=job_id, stage=stage, attempt=attempt)
    logger.info("job started")

    with tempfile.TemporaryDirectory(prefix="clipo-") as tmp:
        state = {"percent": 0.0, "sent_percent": -1.0, "sent_at": 0.0}
        cancelled = asyncio.Event()

        async def send() -> None:
            try:
                if not await client.progress(job_id, worker_id, attempt, state["percent"]):
                    cancelled.set()
            except ApiUnavailable as exc:
                logger.warning("progress not delivered", error=str(exc))
            else:
                state["sent_at"] = time.monotonic()
                state["sent_percent"] = state["percent"]

        async def report(percent: float) -> None:
            state["percent"] = max(state["percent"], percent)
            elapsed = time.monotonic() - state["sent_at"]
            moved = state["percent"] - state["sent_percent"] >= 1.0
            # Also call when progress is flat: every call doubles as a cancellation check, and a slow stage
            # (many small steps) must still notice "stop" within a few seconds, not after a 1% change.
            if elapsed >= PROGRESS_MIN_INTERVAL and (moved or elapsed >= PROGRESS_MAX_INTERVAL):
                await send()

        async def heartbeat() -> None:
            # Keeps the job alive (and picks up cancellation) while a handler is busy without reporting progress.
            while True:
                await asyncio.sleep(settings.heartbeat_seconds)
                await send()

        async def submit_chunk(index: int, body: dict) -> None:
            await client.submit_chunk(job_id, worker_id, attempt, index, body)

        async def frame_urls(count: int) -> list[dict]:
            return await client.frame_urls(job_id, worker_id, attempt, count)

        async def submit_analysis(frame_id: str, body: dict) -> None:
            await client.submit_analysis(job_id, worker_id, attempt, frame_id, body)

        async def submit_window(index: int, body: dict) -> None:
            await client.submit_window(job_id, worker_id, attempt, index, body)

        ctx = JobContext(
            settings=settings,
            workdir=Path(tmp),
            report=report,
            cancelled=cancelled,
            transcriber=transcriber,
            submit_chunk=submit_chunk,
            frame_urls=frame_urls,
            vision=vision,
            submit_analysis=submit_analysis,
            llm=llm,
            submit_window=submit_window,
        )
        beat = asyncio.ensure_future(heartbeat())
        try:
            result = await handler(ctx, started["input"])
        except JobCancelled:
            logger.info("job cancelled, stopping")
            return "cancelled"
        except JobNotActive:
            logger.info("no longer the owner of this job, stopping")
            return "cancelled"
        except JobError as err:
            return await _report_failure(client, job_id, worker_id, attempt, err.code, err.message, err.retryable, logger)
        except Exception as exc:  # noqa: BLE001 - a bug must fail the job cleanly, not kill the worker
            logger.exception("unexpected error in handler")
            return await _report_failure(
                client, job_id, worker_id, attempt, "WORKER_ERROR", f"Unexpected worker error: {scrub(str(exc), 120)}", True, logger
            )
        finally:
            beat.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await beat

        if cancelled.is_set():
            logger.info("cancelled during the last step, discarding result")
            return "cancelled"
        try:
            await client.complete(job_id, worker_id, attempt, result)
        except JobNotActive:
            logger.info("result no longer wanted (cancelled or taken over)")
            return "cancelled"
        logger.info("job completed")
        return "completed"


async def _report_failure(client, job_id, worker_id, attempt, code, message, retryable, logger) -> str:
    logger.warning("job failed", code=code, retryable=retryable, message=message)
    try:
        await client.fail(job_id, worker_id, attempt, code, message, retryable)
    except JobNotActive:
        return "cancelled"
    return "failed"


# ---- RabbitMQ consumer ----------------------------------------------------------------


class HealthFile:
    """Touched while the consume loop is alive; the container healthcheck reads its age."""

    def __init__(self, path: str):
        self.path = Path(path)

    def touch(self) -> None:
        try:
            self.path.write_text(str(time.time()))
        except OSError:
            pass


async def run_worker(stage: str, settings: Settings) -> None:
    import aio_pika  # imported here so unit tests of process_job do not need a broker client

    if stage not in HANDLERS:
        raise SystemExit(f"unknown stage {stage!r}; expected one of {sorted(HANDLERS)}")
    client = JobApiClient(settings.internal_api_url, settings.internal_api_token, prefix="renders" if stage == "rendering" else "jobs")
    worker_id = make_worker_id(stage)
    health = HealthFile(settings.health_file)
    transcriber: Optional[TranscriptionProvider] = None
    if stage == "transcription":
        from app.transcription.elevenlabs import ElevenLabsProvider

        transcriber = ElevenLabsProvider(
            settings.elevenlabs_api_key,
            model=settings.elevenlabs_stt_model,
            base_url=settings.elevenlabs_base_url,
            timeout=settings.transcribe_timeout_seconds,
        )
    vision: Optional[VisionProvider] = None
    if stage == "visual-analysis":
        from app.vision.openai_compat import OpenAICompatibleVision

        vision = OpenAICompatibleVision(
            settings.vision_api_key,
            model=settings.vision_model,
            base_url=settings.vision_base_url,
            timeout=settings.vision_timeout_seconds,
        )
    llm: Optional[LLMProvider] = None
    if stage == "highlights":
        from app.llm.openai_compat import OpenAICompatibleLLM

        llm = OpenAICompatibleLLM(
            settings.llm_api_key,
            model=settings.llm_model,
            base_url=settings.llm_base_url,
            timeout=settings.llm_timeout_seconds,
        )
    stop = asyncio.Event()
    in_flight: set[asyncio.Task] = set()

    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        with contextlib.suppress(NotImplementedError):  # not supported on Windows event loops
            loop.add_signal_handler(sig, stop.set)

    connection = await aio_pika.connect_robust(settings.rabbitmq_url, heartbeat=30)
    channel = await connection.channel()
    await channel.set_qos(prefetch_count=settings.worker_concurrency)

    # The API owns the topology (queue arguments, dead-lettering). Wait for it rather than redeclare it differently.
    queue = None
    while queue is None and not stop.is_set():
        try:
            queue = await channel.get_queue(f"clipo.{stage}", ensure=True)
        except Exception as exc:  # noqa: BLE001
            log.warning("queue not ready, waiting for the API to create it", queue=f"clipo.{stage}", error=str(exc))
            channel = await connection.channel()
            await channel.set_qos(prefetch_count=settings.worker_concurrency)
            await asyncio.sleep(3)

    async def on_message(message: "aio_pika.abc.AbstractIncomingMessage") -> None:
        try:
            payload = json.loads(message.body)
            job_id = str(payload["jobId"])
            uuid.UUID(job_id)
        except (ValueError, KeyError, TypeError):
            log.error("malformed message, sending to the dead-letter queue", message_id=message.message_id)
            await message.reject(requeue=False)  # poison message: parked in clipo.<stage>.dead for inspection
            return
        try:
            await process_job(job_id, stage=stage, client=client, settings=settings, worker_id=worker_id, transcriber=transcriber, vision=vision, llm=llm)
        except ApiUnavailable as exc:
            log.error("api unreachable, will redeliver", job_id=job_id, error=str(exc))
            await asyncio.sleep(5)  # avoid a hot redelivery loop while the API is down
            await message.nack(requeue=True)
            return
        except Exception:  # noqa: BLE001
            log.exception("unexpected error processing message", job_id=job_id)
            await asyncio.sleep(5)
            await message.nack(requeue=True)
            return
        await message.ack()

    def spawn(message: "aio_pika.abc.AbstractIncomingMessage") -> None:
        task = asyncio.ensure_future(on_message(message))
        in_flight.add(task)
        task.add_done_callback(in_flight.discard)

    consumer_tag = await queue.consume(spawn) if queue else None
    log.info("worker ready", stage=stage, concurrency=settings.worker_concurrency, worker_id=worker_id)

    while not stop.is_set():
        health.touch()
        with contextlib.suppress(asyncio.TimeoutError):
            await asyncio.wait_for(stop.wait(), timeout=10)

    log.info("shutting down: no new jobs, waiting for in-flight work", in_flight=len(in_flight))
    if queue and consumer_tag:
        await queue.cancel(consumer_tag)
    if in_flight:
        _, pending = await asyncio.wait(in_flight, timeout=settings.shutdown_grace_seconds)
        for task in pending:
            task.cancel()  # unacknowledged: the broker redelivers it and the API's reconciler recovers the job
    await connection.close()
    await client.aclose()
    for provider in (transcriber, vision, llm):
        if provider is not None and hasattr(provider, "aclose"):
            await provider.aclose()
