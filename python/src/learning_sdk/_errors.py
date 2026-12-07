from __future__ import annotations

from typing import Literal, get_args

# The codes this package raises. docs/ERROR-CODES.md documents each one, and a test keeps this
# list a subset of that table. The Node package raises a longer list: it also has the capture
# client, the ATIF codec and the event validator.
LearningErrorCode = Literal[
    "INVALID_CONFIG",
    "INVALID_REQUEST",
    "CREDENTIAL_UNAVAILABLE",
    "TIMEOUT",
    "CONNECTION_FAILED",
    "INVALID_RESPONSE",
    "INVALID_RECEIPT",
    "INVALID_GRANT",
    "RESPONSE_TOO_LARGE",
    "RECEIPT_UNCONFIRMED",
    "REQUEST_REFUSED",
    "IDEMPOTENCY_KEY_CONFLICT",
    "TRAJECTORY_NOT_SEALED",
    "TRAJECTORY_ATIF_TOO_LARGE",
    "VALIDATION_ERROR",
    "RATE_LIMIT_EXCEEDED",
    "TRAJECTORY_APP_USER_CONFLICT",
    "TRAJECTORY_CLOSED",
    "TRAJECTORIES_NOT_ENABLED",
    "ENTITLEMENT_UNAVAILABLE",
    "MARKETPLACE_LICENSE_REQUIRED",
]
LEARNING_ERROR_CODES: tuple[str, ...] = get_args(LearningErrorCode)


class LearningError(Exception):
    """The one error this package raises.

    Switch on ``code``. The message is the code, never a response body, a key or a token.
    ``status`` is the HTTP status of the reply, or the status your own route should return for
    a failure found before any request. ``retryable`` means the same request, with the same
    batch ID and bytes, may succeed later. ``server_code`` is the server's own plain uppercase
    error code, when it sent one.
    """

    def __init__(
        self,
        code: LearningErrorCode,
        *,
        status: int | None = None,
        retryable: bool = False,
        server_code: str | None = None,
    ) -> None:
        super().__init__(code)
        self.code: LearningErrorCode = code
        self.status = status
        self.retryable = retryable
        self.server_code = server_code
