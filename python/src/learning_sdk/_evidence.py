from __future__ import annotations

import hashlib
import http.client
import json
import re
import unicodedata
from collections.abc import Sequence
from typing import Literal, TypedDict, cast
from urllib.parse import quote

from ._event import utf16_length
from ._http import ResponseBodyUnavailable, Transport, endpoint, post_json

EvidenceFormat = Literal[
    "ag-ui", "atif", "claude-code", "codex", "otlp", "recording-interpretation"
]
_FORMATS = {"ag-ui", "atif", "claude-code", "codex", "otlp", "recording-interpretation"}
_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}")
_CONTENT_LIMIT = 1024 * 1024
_SERVER_CODE = re.compile(r"[A-Z][A-Z0-9_]{0,127}")


class EvidenceReceipt(TypedDict):
    sourceId: str
    batchId: str
    trajectoryId: str
    revisionId: str
    eventCount: int
    sha256: str


class EvidenceSubmissionError(Exception):
    """A transport or admission failure safe to log without the content or project key.

    ``retryable`` means the same batch ID and bytes may succeed later. ``server_code`` is
    the server's own error code, when it sent a plain uppercase one.
    """

    def __init__(
        self,
        status: int,
        code: str,
        *,
        retryable: bool = False,
        server_code: str | None = None,
    ) -> None:
        super().__init__(code)
        self.status = status
        self.code = code
        self.retryable = retryable
        self.server_code = server_code


def _is_id(value: object) -> bool:
    return isinstance(value, str) and _ID.fullmatch(value) is not None


def _problem_metadata(value: object) -> tuple[str | None, bool | None]:
    # A Problem carries code and retryable at the top; a REST error nests them in "error".
    # Only an uppercase code is kept; free text never is.
    if not isinstance(value, dict):
        return None, None
    code = value.get("code")
    retryable = value.get("retryable")
    return (
        code if isinstance(code, str) and _SERVER_CODE.fullmatch(code) else None,
        retryable if isinstance(retryable, bool) else None,
    )


def _refusal(status: int, body: object) -> EvidenceSubmissionError:
    server_code, retryable = _problem_metadata(body)
    if server_code is None and retryable is None and isinstance(body, dict):
        server_code, retryable = _problem_metadata(body.get("error"))
    conflict = status == 409 and server_code == "IDEMPOTENCY_KEY_CONFLICT"
    if retryable is None:
        # Without the server's flag, only a timeout, rate limit or server failure may pass later.
        retryable = status in (408, 429) or status >= 500
    return EvidenceSubmissionError(
        status,
        "IDEMPOTENCY_KEY_CONFLICT" if conflict else "SUBMISSION_REFUSED",
        retryable=retryable and not conflict,
        server_code=server_code,
    )


class EvidenceSubmitter:
    """Submit authorized UTF-8 evidence files from a trusted application server."""

    def __init__(
        self,
        *,
        app_api_url: str,
        organization_id: str,
        project_id: str,
        api_key: str,
        timeout: float = 15,
        transport: Transport | None = None,
    ) -> None:
        try:
            base = endpoint(app_api_url, False)
        except ValueError:
            raise EvidenceSubmissionError(500, "INVALID_SUBMISSION_CONFIG") from None
        if not (
            isinstance(organization_id, str)
            and 1 <= utf16_length(organization_id) <= 255
            and isinstance(project_id, str)
            and re.fullmatch(r"[1-9][0-9]{0,9}", project_id)
            and int(project_id) <= 2147483647
            and isinstance(api_key, str)
            and api_key.strip()
        ):
            raise EvidenceSubmissionError(500, "INVALID_SUBMISSION_CONFIG")
        self._base = f"{base}/api/v2/organizations/{quote(organization_id, safe='')}/projects/{quote(project_id, safe='')}/learning-evidence/sources"
        self._api_key = api_key
        self._timeout = timeout
        self._transport = transport

    def submit(
        self,
        *,
        source_id: str,
        batch_id: str,
        trajectory_id: str,
        app_user_id: str,
        format: EvidenceFormat,
        content: str,
        gaps: Sequence[str] | None = None,
    ) -> EvidenceReceipt:
        """Submit one redacted file.

        When an error has ``retryable`` set, retry later with the same batch ID and bytes.
        A new batch ID can store the file twice.
        """
        invalid = EvidenceSubmissionError(400, "INVALID_BATCH")
        if not (
            all(_is_id(value) for value in (source_id, batch_id, trajectory_id))
            and isinstance(app_user_id, str)
            and 1 <= utf16_length(app_user_id) <= 255
            and not any(unicodedata.category(c) == "Cc" for c in app_user_id)
            and isinstance(format, str)
            and format in _FORMATS
            and isinstance(content, str)
            and 1 <= len(content) <= _CONTENT_LIMIT
        ):
            raise invalid
        batch: dict[str, object] = dict(
            batchId=batch_id,
            trajectoryId=trajectory_id,
            appUserId=app_user_id,
            format=format,
            content=content,
        )
        if gaps is not None:
            if (
                isinstance(gaps, (str, bytes))
                or not isinstance(gaps, Sequence)
                or len(gaps) > 64
                or not all(
                    isinstance(g, str) and 1 <= utf16_length(g) <= 256 for g in gaps
                )
            ):
                raise invalid
            batch["gaps"] = list(gaps)
        try:
            raw = content.encode("utf-8")
            data = json.dumps(batch, ensure_ascii=False, separators=(",", ":")).encode(
                "utf-8"
            )
        except UnicodeError:
            raise invalid from None
        if len(raw) > _CONTENT_LIMIT or len(data) > 3 * _CONTENT_LIMIT:
            raise invalid
        # Only these exceptions are converted. KeyboardInterrupt and asyncio.CancelledError
        # pass through unchanged, so a cancellation never looks like a connection failure.
        try:
            status, body = post_json(
                f"{self._base}/{quote(source_id, safe='')}/batches",
                data,
                self._api_key,
                self._timeout,
                self._transport,
                require_body=True,
            )
        except ResponseBodyUnavailable as error:
            if 200 <= error.status < 300:
                # The server reported success, but its receipt was missing or cut off.
                raise EvidenceSubmissionError(
                    502, "RECEIPT_UNCONFIRMED", retryable=True
                ) from None
            raise _refusal(error.status, None) from None
        except (OSError, http.client.HTTPException, ValueError):
            # No reply, including the timeout: the server may or may not have stored it.
            raise EvidenceSubmissionError(
                503, "CONNECTION_FAILED", retryable=True
            ) from None
        if not 200 <= status < 300:
            raise _refusal(status, body)
        expected = dict(
            sourceId=source_id,
            batchId=batch_id,
            trajectoryId=trajectory_id,
            sha256=hashlib.sha256(raw).hexdigest(),
        )
        if not (
            isinstance(body, dict)
            and all(body.get(k) == v for k, v in expected.items())
            and _is_id(body.get("revisionId"))
            and type(body.get("eventCount")) is int
            and 1 <= body["eventCount"] <= 2_147_483_647
        ):
            raise EvidenceSubmissionError(502, "INVALID_RECEIPT")
        return cast(
            EvidenceReceipt, {k: body[k] for k in EvidenceReceipt.__annotations__}
        )
