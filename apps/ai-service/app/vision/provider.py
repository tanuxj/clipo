"""Vision-model provider interface (spec section 7, stage 6).

The pipeline only knows: "describe this frame as a validated structure". Which service answers is a deployment choice.
The model's output is untrusted: it is parsed against a strict schema here and again by the API, and never executed.
"""

import re
from pathlib import Path
from typing import Literal, Optional, Protocol

from pydantic import BaseModel, ConfigDict, Field, field_validator

ContentType = Literal["talking_head", "screen_share", "slides", "whiteboard", "product", "b_roll", "text_graphic", "other"]
SpeakerPosition = Literal["left", "center", "right", "multiple", "none"]
VerticalCrop = Literal["good", "risky", "poor"]

_CONTROL = re.compile(r"[\u0000-\u001f\u007f‪-‮⁦-⁩]")


def _clean(value: str) -> str:
    return re.sub(r"\s+", " ", _CONTROL.sub(" ", value)).strip()


class FrameAnalysis(BaseModel):
    """What we accept from a model about ONE frame. Anything else is rejected, not repaired."""

    model_config = ConfigDict(extra="ignore")  # unknown keys are dropped, never stored

    content_type: ContentType
    people_count: int = Field(ge=0, le=50)
    speaker_position: SpeakerPosition
    subject: str = Field(max_length=200)
    has_on_screen_text: bool
    vertical_crop: VerticalCrop
    vertical_crop_reason: str = Field(max_length=240)

    # Text is cleaned, then cut to length: a wordy answer is still a usable answer, so it is shortened rather than rejected.
    @field_validator("subject", mode="before")
    @classmethod
    def _subject(cls, v):
        if not isinstance(v, str):
            raise ValueError("must be text")
        return _clean(v)[:200]

    @field_validator("vertical_crop_reason", mode="before")
    @classmethod
    def _reason(cls, v):
        if not isinstance(v, str):
            raise ValueError("must be text")
        return _clean(v)[:240]

    def to_api(self) -> dict:
        return {
            "contentType": self.content_type,
            "peopleCount": self.people_count,
            "speakerPosition": self.speaker_position,
            "subject": self.subject[:200],
            "hasOnScreenText": self.has_on_screen_text,
            "verticalCrop": self.vertical_crop,
            "verticalCropReason": self.vertical_crop_reason,
        }


class AnalysisRejected(Exception):
    """The model answered but not with something usable for THIS frame. Recorded per frame; it does not fail the job."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


class VisionProvider(Protocol):
    name: str
    model: str

    async def analyze(self, image_path: Path) -> FrameAnalysis: ...
