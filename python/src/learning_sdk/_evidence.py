from __future__ import annotations

import hashlib
import json
import re
import uuid
from collections.abc import Sequence
from typing import Any, Literal, TypedDict, cast

from ._errors import LearningError
from ._http import Credential, Transport, refusal, segment
from ._page import Page, invalid_response, parse_page
from ._project import Project

EvidenceFormat = Literal["ag-ui", "atif", "claude-code", "codex", "otlp"]
SourceAccess = Literal["granted", "revoked"]
_CONTENT_LIMIT = 1024 * 1024
_BATCH_ID = re.compile(r"[\x21-\x7e]{1,128}")
_READ_LIMIT = 1024 * 1024
_EVENTS_LIMIT = 16 * 1024 * 1024


class EvidenceReceipt(TypedDict):
    sourceId: str
    batchId: str
    trajectoryId: str
    revisionId: str
    eventCount: int  # All events through this revision, across every accepted file.
    sha256: str


class SourceActions(TypedDict):
    withdrawConsent: bool
    grantConsent: bool
    disableOperator: bool
    enableOperator: bool


class SourceHealth(TypedDict):
    sourceId: str
    access: SourceAccess
    lastSealedAt: str | None
    lastStagedAt: str | None
    pendingBatches: int
    knownGaps: int
    ownership: Literal["self", "project"]
    contributorAccess: SourceAccess
    operatorAccess: SourceAccess
    canManage: bool
    actions: SourceActions


class EvidenceRevisionSummary(TypedDict):
    batchId: str
    sourceId: str
    trajectoryId: str
    revisionId: str
    eventCount: int
    sha256: str
    rangeStart: int
    cutoff: str
    gaps: list[str]
    format: str
    converterVersion: str


class EvidenceRange(EvidenceRevisionSummary):
    sequence: int


class _ManifestBase(EvidenceRevisionSummary):
    items: list[EvidenceRange]
    nextCursor: str | None


class EvidenceManifest(_ManifestBase, total=False):
    """A sealed revision. ``items`` is one page of its producing ranges (``ranges`` on the
    wire) and ``nextCursor`` pages through them. ``metadata`` comes with
    ``include="metadata"``."""

    metadata: dict[str, Any] | None


class EvidenceEvent(TypedDict):
    id: str
    event: dict[str, Any]


def _invalid_request() -> LearningError:
    return LearningError("INVALID_REQUEST", status=400)


class EvidenceClient:
    """Submit, read and erase a Project's evidence from a trusted application server.

    ``api_key`` is a Project key, or a function that returns a user or federated token. The
    organization and Project IDs are required: the REST paths name them. Every method raises
    ``LearningError``. Each call blocks for up to ``timeout`` seconds. In an async framework,
    call it with ``asyncio.to_thread``.
    """

    def __init__(
        self,
        *,
        app_api_url: str,
        organization_id: str,
        project_id: str,
        api_key: Credential,
        timeout: float = 15,
        transport: Transport | None = None,
    ) -> None:
        self._project = Project(
            app_api_url=app_api_url,
            organization_id=organization_id,
            project_id=project_id,
            api_key=api_key,
            timeout=timeout,
            transport=transport,
        )
        self._api = self._project.api
        self._evidence = f"{self._project.root}/learning/evidence"

    def _source(self, source_id: str) -> str:
        return f"{self._evidence}/sources/{segment(source_id)}"

    def _revision(self, source_id: str, trajectory_id: str, revision_id: str) -> str:
        return (
            f"{self._source(source_id)}/trajectories/{segment(trajectory_id)}"
            f"/revisions/{segment(revision_id)}"
        )

    def _read(
        self,
        path: str,
        query: dict[str, str | int | None],
        limit: int = _READ_LIMIT,
    ) -> Any:
        return self._project.read(path, query, limit)

    def _write(
        self,
        method: str,
        path: str,
        body: object = None,
        headers: dict[str, str] | None = None,
    ) -> None:
        reply = self._api.send(
            method,
            path,
            headers=headers,
            body=None if body is None else json.dumps(body).encode("utf-8"),
            expect_body=False,
        )
        if not reply.ok:
            raise refusal(reply)

    def submit(
        self,
        *,
        source_id: str,
        batch_id: str,
        trajectory_id: str,
        end_user_id: str,
        format: EvidenceFormat,
        content: str,
        gaps: Sequence[str] | None = None,
    ) -> EvidenceReceipt:
        """Submit one redacted file on an authorized source.

        When an error has ``retryable`` set, retry later with the same batch ID and bytes.
        A new batch ID can store the file twice. The server owns every limit except the ones
        that protect the receipt digest.
        """
        if not (
            isinstance(batch_id, str)
            and _BATCH_ID.fullmatch(batch_id)
            and all(
                isinstance(value, str) and value
                for value in (trajectory_id, end_user_id, format)
            )
            and isinstance(content, str)
            and content
        ):
            raise _invalid_request()
        # The batch ID is the Idempotency-Key header, not a body field.
        batch: dict[str, object] = dict(
            trajectoryId=trajectory_id,
            endUserId=end_user_id,
            format=format,
            content=content,
        )
        if gaps is not None:
            batch["gaps"] = list(gaps)
        try:
            raw = content.encode("utf-8")  # A lone surrogate cannot be encoded.
            data = json.dumps(batch, ensure_ascii=False, separators=(",", ":")).encode(
                "utf-8"
            )
        except UnicodeError:
            raise _invalid_request() from None
        if len(raw) > _CONTENT_LIMIT or len(data) > 3 * _CONTENT_LIMIT:
            raise _invalid_request()
        reply = self._api.send(
            "POST",
            f"{self._source(source_id)}/batches",
            headers={"Idempotency-Key": batch_id},
            body=data,
            cut_off="RECEIPT_UNCONFIRMED",
        )
        if not reply.ok:
            raise refusal(reply)
        expected = dict(
            sourceId=source_id,
            batchId=batch_id,
            trajectoryId=trajectory_id,
            sha256=hashlib.sha256(raw).hexdigest(),
        )
        body = reply.data
        if not (
            isinstance(body, dict)
            and all(body.get(k) == v for k, v in expected.items())
            and isinstance(body.get("revisionId"), str)
            and body["revisionId"]
            and type(body.get("eventCount")) is int
            and body["eventCount"] >= 1
        ):
            raise LearningError("INVALID_RECEIPT", status=502)
        return cast(
            EvidenceReceipt, {k: body[k] for k in EvidenceReceipt.__annotations__}
        )

    def set_source_access(
        self,
        source_id: str,
        *,
        access: SourceAccess,
        authority: Literal["contributor", "operator"] | None = None,
    ) -> None:
        """Grant or revoke access to a source. A contributor controls consent for its own data.

        The server takes no Idempotency-Key or If-Match here by reviewed exception: the call
        sets one fixed state, so a repeat is harmless.
        """
        change: dict[str, str] = {"access": access}
        if authority is not None:
            change["authority"] = authority
        self._write("PUT", self._source(source_id), change)

    def grant_consent(self, source_id: str) -> None:
        """Record the contributor's consent to use the source's evidence."""
        self.set_source_access(source_id, access="granted", authority="contributor")

    def withdraw_consent(self, source_id: str) -> None:
        """Withdraw the contributor's consent. It applies to later evidence and derived reads."""
        self.set_source_access(source_id, access="revoked", authority="contributor")

    def list_sources(
        self, *, cursor: str | None = None, limit: int | None = None
    ) -> Page:
        return parse_page(
            self._read(f"{self._evidence}/sources", {"cursor": cursor, "limit": limit})
        )

    def read_source_health(self, source_id: str) -> SourceHealth:
        data = self._read(f"{self._source(source_id)}/health", {})
        if not isinstance(data, dict) or not isinstance(data.get("sourceId"), str):
            raise invalid_response()
        return cast(SourceHealth, data)

    def list_revisions(
        self,
        *,
        trajectory_id: str | None = None,
        thread_id: str | None = None,
        cursor: str | None = None,
        limit: int | None = None,
    ) -> Page:
        return parse_page(
            self._read(
                f"{self._evidence}/revisions",
                {
                    "trajectoryId": trajectory_id,
                    "threadId": thread_id,
                    "cursor": cursor,
                    "limit": limit,
                },
            )
        )

    def read_revision(
        self,
        *,
        source_id: str,
        trajectory_id: str,
        revision_id: str,
        include: Literal["metadata"] | None = None,
        cursor: str | None = None,
        limit: int | None = None,
    ) -> EvidenceManifest:
        """The manifest lists its producing ranges one page at a time. ``include="metadata"``
        adds the producing agent of an ``atif`` upload."""
        data = self._read(
            self._revision(source_id, trajectory_id, revision_id),
            {"include": include, "cursor": cursor, "limit": limit},
        )
        if not isinstance(data, dict) or not isinstance(data.get("revisionId"), str):
            raise invalid_response()
        # The wire names the page ``ranges``. It is ``items`` here, like every other list.
        summary = {k: v for k, v in data.items() if k not in ("ranges", "nextCursor")}
        return cast(EvidenceManifest, {**summary, **parse_page(data, "ranges")})

    def read_events(
        self,
        *,
        source_id: str,
        trajectory_id: str,
        revision_id: str,
        cursor: str | None = None,
        limit: int | None = None,
    ) -> Page:
        return parse_page(
            self._read(
                f"{self._revision(source_id, trajectory_id, revision_id)}/events",
                {"cursor": cursor, "limit": limit},
                _EVENTS_LIMIT,
            )
        )

    def read_event(
        self,
        *,
        source_id: str,
        trajectory_id: str,
        revision_id: str,
        event_id: str,
    ) -> EvidenceEvent:
        """Resolve one event by its native ID."""
        if not isinstance(event_id, str) or not event_id:
            raise _invalid_request()
        data = self._read(
            f"{self._revision(source_id, trajectory_id, revision_id)}/event",
            {"eventId": event_id},
            _EVENTS_LIMIT,
        )
        if (
            not isinstance(data, dict)
            or not isinstance(data.get("id"), str)
            or not isinstance(data.get("event"), dict)
        ):
            raise invalid_response()
        return cast(EvidenceEvent, data)

    def erase_subject(
        self, end_user_id: str, *, idempotency_key: str | None = None
    ) -> None:
        """Erase an end user from Learning (``eraseEvidenceSubject``).

        A Project key may erase a subject only when every source that holds it belongs to a
        Project key of the same Project. If a Recording or a person's source also holds it,
        the server answers 403 (``REQUEST_REFUSED``). A user, CLI or federated token with
        ``learning-evidence:delete`` has no such limit.

        The call carries an ``Idempotency-Key``. To retry after an uncertain failure, pass the
        same ``idempotency_key`` again. A fresh random key is used when you pass none. A repeat
        keeps the first erasure time.
        """
        key = str(uuid.uuid4()) if idempotency_key is None else idempotency_key
        if not (isinstance(key, str) and _BATCH_ID.fullmatch(key)):
            raise _invalid_request()
        self._write(
            "DELETE",
            f"{self._evidence}/subjects/{segment(end_user_id)}",
            headers={"Idempotency-Key": key},
        )
