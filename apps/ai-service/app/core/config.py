from functools import lru_cache

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Validated at startup; a missing/invalid value fails fast with a clear message."""

    model_config = SettingsConfigDict(env_file=None, extra="ignore", populate_by_name=True)

    environment: str = Field(default="development", alias="ENVIRONMENT")
    service_name: str = "clipo-ai-service"
    log_level: str = Field(default="INFO", alias="LOG_LEVEL")
    ffmpeg_path: str = Field(default="ffmpeg", alias="FFMPEG_PATH")
    ffprobe_path: str = Field(default="ffprobe", alias="FFPROBE_PATH")

    # ---- workers ----
    rabbitmq_url: str = Field(default="amqp://clipo:clipo@localhost:5672", alias="RABBITMQ_URL")
    # The API's worker protocol (never the public /api). Compose points this at the api service.
    internal_api_url: str = Field(default="http://localhost:4000/internal/v1", alias="INTERNAL_API_URL")
    internal_api_token: str = Field(default="", alias="INTERNAL_API_TOKEN")
    # Jobs this process runs at once. Probing is light; audio extraction is CPU-bound, so keep it low.
    worker_concurrency: int = Field(default=2, alias="WORKER_CONCURRENCY", ge=1, le=32)
    probe_timeout_seconds: float = Field(default=60.0, alias="PROBE_TIMEOUT_SECONDS", gt=0)
    # ffmpeg may run for 300 s plus this many seconds per second of audio before it is killed.
    ffmpeg_timeout_factor: float = Field(default=0.5, alias="FFMPEG_TIMEOUT_FACTOR", gt=0)
    heartbeat_seconds: float = Field(default=10.0, alias="HEARTBEAT_SECONDS", gt=0)
    shutdown_grace_seconds: float = Field(default=60.0, alias="SHUTDOWN_GRACE_SECONDS", gt=0)
    health_file: str = Field(default="/tmp/clipo-worker-health", alias="WORKER_HEALTH_FILE")

    # ---- transcription (ElevenLabs Scribe) ----
    # The key lives only on the transcription worker. The API never sees it.
    elevenlabs_api_key: str = Field(default="", alias="ELEVENLABS_API_KEY")
    elevenlabs_base_url: str = Field(default="https://api.elevenlabs.io", alias="ELEVENLABS_BASE_URL")
    elevenlabs_stt_model: str = Field(default="scribe_v2", alias="ELEVENLABS_STT_MODEL")
    # A synchronous call for a long chunk can take a while; this bounds one HTTP request.
    transcribe_timeout_seconds: float = Field(default=600.0, alias="TRANSCRIBE_TIMEOUT_SECONDS", gt=0)

    # ---- scenes ----
    # The scene stage reads the whole original once (a small proxy), so allow generous time per second of video.
    scenes_timeout_factor: float = Field(default=1.0, alias="SCENES_TIMEOUT_FACTOR", gt=0)

    # ---- rendering ----
    # Encoding is CPU-bound: the deadline is 300 s plus this many seconds per second of output.
    render_timeout_factor: float = Field(default=4.0, alias="RENDER_TIMEOUT_FACTOR", gt=0)

    # ---- visual analysis (any OpenAI-compatible chat-completions API with image input) ----
    # The key lives only on the visual worker. The API never sees it.
    vision_api_key: str = Field(default="", alias="VISION_API_KEY")
    vision_base_url: str = Field(default="https://api.openai.com/v1", alias="VISION_BASE_URL")
    # No default model: names change, and picking one for you would be a guess.
    vision_model: str = Field(default="", alias="VISION_MODEL")
    vision_timeout_seconds: float = Field(default=120.0, alias="VISION_TIMEOUT_SECONDS", gt=0)

    # ---- highlights (any OpenAI-compatible chat-completions API) ----
    # The key lives only on the highlights worker. The API never sees it. No default model: names change.
    llm_api_key: str = Field(default="", alias="LLM_API_KEY")
    llm_base_url: str = Field(default="https://api.openai.com/v1", alias="LLM_BASE_URL")
    llm_model: str = Field(default="", alias="LLM_MODEL")
    llm_timeout_seconds: float = Field(default=180.0, alias="LLM_TIMEOUT_SECONDS", gt=0)


@lru_cache
def get_settings() -> Settings:
    return Settings()
