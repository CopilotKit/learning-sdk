from __future__ import annotations

from typing import Literal, get_args

# The codes this package raises. docs/ERROR-CODES.md documents each one, and a test keeps this
# list equal to the codes that table marks for Python. The browser capture and the ATIF codec
# raise a few more, in the npm packages only.
LearningErrorCode = Literal[
    "INVALID_CONFIG",
    "INVALID_ARGUMENT",
    "UNAUTHORIZED",
    "FORBIDDEN",
    "NOT_FOUND",
    "CONFLICT",
    "IDEMPOTENCY_CONFLICT",
    "NOT_ENTITLED",
    "RATE_LIMITED",
    "SERVER_ERROR",
    "TIMEOUT",
    "NETWORK_ERROR",
    "INVALID_RESPONSE",
    "TRAJECTORY_NOT_SEALED",
    "TRAJECTORY_TOO_LARGE",
    "TRAJECTORY_CLOSED",
]

LEARNING_ERROR_CODES: tuple[LearningErrorCode, ...] = get_args(LearningErrorCode)

_MESSAGES: dict[str, str] = {
    "INVALID_CONFIG": "The SDK options are invalid.",
    "INVALID_ARGUMENT": "The arguments are invalid.",
    "UNAUTHORIZED": "The credential was not accepted.",
    "FORBIDDEN": "The credential may not do this.",
    "NOT_FOUND": "Not found.",
    "CONFLICT": "The request conflicts with the current state.",
    "IDEMPOTENCY_CONFLICT": "This idempotency key was already used for a different request.",
    "NOT_ENTITLED": "This feature is not enabled for the organization.",
    "RATE_LIMITED": "Too many requests.",
    "SERVER_ERROR": "Intelligence failed to handle the request.",
    "TIMEOUT": "No reply before the deadline.",
    "NETWORK_ERROR": "Intelligence could not be reached.",
    "INVALID_RESPONSE": "Intelligence sent a reply the SDK cannot use.",
    "TRAJECTORY_NOT_SEALED": "The Trajectory is not sealed yet.",
    "TRAJECTORY_TOO_LARGE": "The Trajectory is too large to export as ATIF.",
    "TRAJECTORY_CLOSED": "The Trajectory is closed.",
}


class LearningError(Exception):
    """The one error the SDK raises. Switch on ``code``.

    The message is a readable sentence and never holds a response body, a key or a token.
    ``retryable`` is true when the same call, with the same batch ID or idempotency key, may
    succeed later.
    """

    def __init__(
        self,
        code: LearningErrorCode,
        *,
        status: int | None = None,
        retryable: bool = False,
        server_code: str | None = None,
        request_id: str | None = None,
        detail: str | None = None,
    ) -> None:
        base = detail or _MESSAGES.get(code, code)
        message = base if status is None else f"{base.rstrip('.')} ({status})."
        super().__init__(message)
        self.code: LearningErrorCode = code
        self.status = status
        self.retryable = retryable
        self.server_code = server_code
        self.request_id = request_id
