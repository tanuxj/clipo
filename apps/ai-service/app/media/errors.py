import re


class JobError(Exception):
    """A failure with a stable code and a message that is safe to show a user.

    `retryable` means "trying again might work" (network, timeouts, a worker hiccup). Corrupt or
    unsupported media is not retryable: retrying would burn quota to fail the same way.
    """

    def __init__(self, code: str, message: str, retryable: bool):
        super().__init__(message)
        self.code = code
        self.message = message
        self.retryable = retryable


class JobCancelled(Exception):
    """The API told us to stop (the user cancelled, or another worker took over)."""


_URL = re.compile(r"https?://[^\s'\"<>]+")


def scrub(text: str, limit: int = 400) -> str:
    """Removes URLs from tool output: signed URLs are credentials and must never reach logs or users."""
    return _URL.sub("<url>", text).strip()[:limit]
