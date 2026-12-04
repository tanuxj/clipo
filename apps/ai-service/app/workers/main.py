"""Entry point: `python -m app.workers.main --stage metadata`."""

import argparse
import asyncio
import logging
import sys

import structlog

from app.core.config import get_settings
from app.workers.handlers import HANDLERS
from app.workers.runner import run_worker


def main() -> None:
    parser = argparse.ArgumentParser(description="Clipo pipeline worker")
    parser.add_argument("--stage", required=True, choices=sorted(HANDLERS), help="the queue to consume")
    args = parser.parse_args()

    settings = get_settings()
    logging.basicConfig(stream=sys.stdout, level=settings.log_level.upper(), format="%(message)s")
    structlog.configure(
        processors=[
            structlog.processors.add_log_level,
            structlog.processors.TimeStamper(fmt="iso"),
            structlog.processors.JSONRenderer(),
        ],
        wrapper_class=structlog.make_filtering_bound_logger(logging.getLevelName(settings.log_level.upper())),
    )
    if not settings.internal_api_token:
        raise SystemExit("INTERNAL_API_TOKEN is required: workers authenticate to the API with it")
    if args.stage == "transcription" and not settings.elevenlabs_api_key:
        raise SystemExit("ELEVENLABS_API_KEY is required for the transcription worker")
    if args.stage == "visual-analysis" and not (settings.vision_api_key and settings.vision_model):
        raise SystemExit("VISION_API_KEY and VISION_MODEL are required for the visual-analysis worker")
    if args.stage == "highlights" and not (settings.llm_api_key and settings.llm_model):
        raise SystemExit("LLM_API_KEY and LLM_MODEL are required for the highlights worker")
    asyncio.run(run_worker(args.stage, settings))


if __name__ == "__main__":
    main()
