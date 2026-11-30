from functools import lru_cache

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Validated at startup; a missing/invalid value fails fast with a clear message."""

    model_config = SettingsConfigDict(env_file=None, extra="ignore")

    environment: str = Field(default="development", alias="ENVIRONMENT")
    service_name: str = "clipo-ai-service"
    log_level: str = Field(default="INFO", alias="LOG_LEVEL")
    ffmpeg_path: str = Field(default="ffmpeg", alias="FFMPEG_PATH")
    ffprobe_path: str = Field(default="ffprobe", alias="FFPROBE_PATH")


@lru_cache
def get_settings() -> Settings:
    return Settings()
