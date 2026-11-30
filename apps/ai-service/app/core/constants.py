"""Mirrors packages/shared-types/src/index.ts. Keep the two in sync."""

JOB_STATUSES = ("PENDING", "QUEUED", "PROCESSING", "RETRYING", "COMPLETED", "FAILED", "CANCELLED")

QUEUE_STAGES = (
    "ingestion",
    "metadata",
    "audio",
    "transcription",
    "scenes",
    "frames",
    "visual-analysis",
    "highlights",
    "clip-generation",
    "rendering",
    "thumbnails",
    "publishing",
    "scheduled-publishing",
    "cleanup",
)
