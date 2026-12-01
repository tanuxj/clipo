"""Speech-to-text provider interface.

The pipeline only knows this contract: "give me the words in this audio file, with times relative to the
start of the file". Which service answers is a deployment choice (ELEVENLABS today), so a second provider
is one new class, not a pipeline change.
"""

from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional, Protocol


@dataclass
class Word:
    text: str
    start: float  # seconds from the start of THIS audio file
    end: float
    confidence: Optional[float] = None  # 0-1 when the provider reports one
    is_event: bool = False  # a non-speech sound such as (laughter)
    speaker: Optional[str] = None  # provider's id; only comparable within one file


@dataclass
class Transcription:
    words: list[Word] = field(default_factory=list)
    language: Optional[str] = None
    language_probability: Optional[float] = None
    provider: str = ""
    model: str = ""


class TranscriptionProvider(Protocol):
    name: str
    model: str

    async def transcribe(self, audio_path: Path, duration_seconds: float) -> Transcription: ...
