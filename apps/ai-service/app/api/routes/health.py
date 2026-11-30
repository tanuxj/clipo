import shutil

from fastapi import APIRouter, Response
from pydantic import BaseModel

from app.core.config import get_settings

router = APIRouter(prefix="/health", tags=["health"])


class Live(BaseModel):
    status: str


class Ready(BaseModel):
    status: str
    checks: dict[str, str]


@router.get("/live", response_model=Live)
def live() -> Live:
    return Live(status="ok")


@router.get("/ready", response_model=Ready)
def ready(response: Response) -> Ready:
    """Ready only when the media binaries the pipelines shell out to are present."""
    settings = get_settings()
    checks = {
        "ffmpeg": "ok" if shutil.which(settings.ffmpeg_path) else "missing",
        "ffprobe": "ok" if shutil.which(settings.ffprobe_path) else "missing",
    }
    healthy = all(v == "ok" for v in checks.values())
    if not healthy:
        response.status_code = 503
    return Ready(status="ok" if healthy else "degraded", checks=checks)
