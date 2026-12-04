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
from ._http import Transport, endpoint, post_json

EvidenceFormat = Literal[
    "ag-ui", "atif", "claude-code", "codex", "otlp", "recording-interpretation"
]
_FORMATS = {"ag-ui", "atif", "claude-code", "codex", "otlp", "recording-interpretation"}
_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}")
_CONTENT_LIMIT = 1024 * 1024


class EvidenceReceipt(TypedDict):
    sourceId: str
    batchId: str
    trajectoryId: str
    revisionId: str
    eventCount: int
    sha256: str


class EvidenceSubmissionError(Exception):
    """A transport or admission failure safe to log without the content or project key."""

    def __init__(self, status: int, code: str) -> None:
        super().__init__(code)
        self.status = status
        self.code = code


def _is_id(value: object) -> bool:
    return isinstance(value, str) and _ID.fullmatch(value) is not None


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
        """Submit one redacted file. Retry an uncertain receipt with the same ID and bytes."""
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
        try:
            status, body = post_json(
                f"{self._base}/{quote(source_id, safe='')}/batches",
                data,
                self._api_key,
                self._timeout,
                self._transport,
            )
        except (OSError, http.client.HTTPException, ValueError):
            raise EvidenceSubmissionError(503, "CONNECTION_FAILED") from None
        if not 200 <= status < 300:
            conflict = (
                status == 409
                and isinstance(body, dict)
                and body.get("code") == "IDEMPOTENCY_KEY_CONFLICT"
            )
            raise EvidenceSubmissionError(
                status, "IDEMPOTENCY_KEY_CONFLICT" if conflict else "SUBMISSION_REFUSED"
            )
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
            and 0 <= body["eventCount"] <= 2_147_483_647
        ):
            raise EvidenceSubmissionError(502, "INVALID_RECEIPT")
        return cast(
            EvidenceReceipt, {k: body[k] for k in EvidenceReceipt.__annotations__}
        )
