"""Language-model provider interface (spec section 7, stage 7).

The pipeline only knows: "answer this prompt with a JSON object". Which service answers is a deployment choice.
The answer is untrusted: it is parsed here only far enough to find the moments, and the API validates every field again
(times, quotes, sentence boundaries, scores) against the stored transcript before believing any of it.
"""

from typing import Protocol


class AnswerRejected(Exception):
    """The model answered, but not with something usable for THIS request. Recorded per transcript window; it does not fail the job."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


class LLMProvider(Protocol):
    name: str
    model: str

    async def complete_json(self, system: str, user: str) -> dict:
        """Returns the model's JSON object. Raises AnswerRejected for an unusable answer, JobError for a service problem."""
        ...
