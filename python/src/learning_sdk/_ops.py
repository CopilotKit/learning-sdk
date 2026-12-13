"""Every SDK call, written once as a generator that yields requests and receives replies.

The sync client runs these with an httpx.Client and the async client with an httpx.AsyncClient,
so both behave the same.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
import sys
import time
import unicodedata
import uuid
from collections.abc import Callable, Generator, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Generic, Literal, TypeVar, get_args, overload

from ._errors import LearningError
from ._http import Reply, Request, invalid_argument, refusal, segment, text
from ._token import CaptureTokenPayload, CaptureTokenSigner, _b64url
from ._types import (
    AttemptCorrection,
    AttemptCorrectionReceipt,
    CaptureSetupField,
    CaptureSetupOutcome,
    CaptureToken,
    Completion,
    Correction,
    EvidenceEvent,
    EvidenceEventDetail,
    EvidenceFormat,
    EvidenceRange,
    EvidenceReceipt,
    EvidenceRevision,
    GraphEntry,
    InboxInsight,
    InboxInsightDetail,
    Insight,
    InsightInboxCounts,
    InsightReadState,
    RevisionRef,
    SkillChange,
    SkillChangeDetail,
    SkillCheckpoint,
    SkillDraft,
    SkillDraftMarker,
    SkillDraftSummary,
    SkillEditReceipt,
    Source,
    SourceAccess,
    Trajectory,
    TrajectoryAtif,
    TrajectoryEvent,
    Workflow,
    WorkflowAcceptance,
    WorkflowAttempt,
    WorkflowCapability,
    WorkflowCitation,
    WorkflowGraph,
    WorkflowMetrics,
    WorkflowOrigin,
    WorkflowReceipt,
    from_wire,
)

T = TypeVar("T")
Op = Generator[Request, Reply, T]

MANAGED_API_URL = "https://api.intelligence.copilotkit.ai"
MANAGED_WS_URL = "wss://realtime.intelligence.copilotkit.ai"
MIB = 1024 * 1024
_HEADER_SAFE = re.compile(r"[\x21-\x7e]{1,128}")
_SCOPE_ID = re.compile(r"[\x21-\x7e]{1,128}")
_JOIN_TOKEN_TTL_MS = 30_000
_MAX_RESUME_AGE_MS = 7 * 24 * 60 * 60 * 1000
_WriteMethod = Literal["POST", "PUT", "PATCH", "DELETE"]
_SHA256 = re.compile(r"[a-f0-9]{64}")
_TEST_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
_EVENT_NAME = re.compile(r"[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)+")
_CONTAINER_ID = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
_EVIDENCE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}")
_EVIDENCE_FORMATS = get_args(EvidenceFormat)
_SURROGATE = re.compile(r"[\ud800-\udfff]")
_EDGE_WHITESPACE = re.compile(r"^[\s\ufeff]+|[\s\ufeff]+$")


def _utf16_length(value: str) -> int:
    return len(value.encode("utf-16-le", errors="surrogatepass")) // 2


def _validate_capture_user_id(value: str) -> None:
    if (
        not isinstance(value, str)
        or not 1 <= _utf16_length(value) <= 1024
        or _EDGE_WHITESPACE.search(value)
        or _SURROGATE.search(value)
    ):
        raise invalid_argument(
            "Use a user_id of 1 to 1,024 characters without surrounding whitespace."
        )


def _setup_id(value: str) -> str:
    if not isinstance(value, str) or not _TEST_ID.fullmatch(value):
        raise invalid_argument("setup_test_id must be the UUID from Desktop setup.")
    return value


def _setup_event_name(value: str) -> str:
    if not isinstance(value, str) or len(value) > 200 or not _EVENT_NAME.fullmatch(value):
        raise invalid_argument("event_name must be the custom event name from Desktop setup.")
    return value


def _valid_setup_field(value: CaptureSetupField) -> bool:
    return (
        value is None
        or isinstance(value, bool)
        or (isinstance(value, str) and _utf16_length(value) <= 120)
        or (isinstance(value, int) and abs(value) <= sys.float_info.max)
        or (isinstance(value, float) and math.isfinite(value))
    )


def _invalid(detail: str | None = None) -> LearningError:
    return LearningError("INVALID_RESPONSE", detail=detail)


@dataclass
class PageData(Generic[T]):
    items: list[T]
    next_cursor: str | None
    extra: dict[str, Any] = field(default_factory=dict)


Loader = Callable[[str | None, "PageData[T] | None"], Op["PageData[T]"]]


def _parse_page(data: Any, item: Callable[[Any], T], key: str = "items") -> PageData[T]:
    if not isinstance(data, dict) or "nextCursor" not in data:
        raise _invalid()
    items = data.get(key)
    cursor = data["nextCursor"]
    if not isinstance(items, list) or not (cursor is None or (isinstance(cursor, str) and cursor)):
        raise _invalid()
    return PageData([item(value) for value in items], cursor)


def _of(cls: type[T]) -> Callable[[Any], T]:
    return lambda value: from_wire(cls, value)


def _timestamp(value: str | datetime | None, name: str) -> str | None:
    if value is None:
        return None
    if isinstance(value, str):
        try:
            value = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            raise invalid_argument(f"{name} is not a valid time.") from None
    if not isinstance(value, datetime):
        raise invalid_argument(f"{name} is not a valid time.")
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _time_range(start: str | datetime | None, end: str | datetime | None) -> dict[str, str | None]:
    start_iso = _timestamp(start, "start")
    end_iso = _timestamp(end, "end")
    if start_iso is not None and end_iso is not None and start_iso >= end_iso:
        raise invalid_argument("start must be before end.")
    return {"start": start_iso, "end": end_iso}


def _scope_id(value: Any) -> str | None:
    if isinstance(value, int) and not isinstance(value, bool):
        value = str(value)
    return (
        value
        if isinstance(value, str) and value not in (".", "..") and _SCOPE_ID.fullmatch(value)
        else None
    )


def _version(value: object, name: str = "version", *, minimum: int = 0) -> int:
    if type(value) is not int or not minimum <= value <= 2147483646:
        raise invalid_argument(f"{name} must be a whole number from {minimum} to 2147483646.")
    return value


def write_headers(
    idempotency_key: str,
    *,
    expected_version: int | None = None,
    if_match: str | None = None,
) -> dict[str, str]:
    if not isinstance(idempotency_key, str) or not _HEADER_SAFE.fullmatch(idempotency_key):
        raise invalid_argument("idempotency_key must be 1 to 128 visible ASCII characters.")
    headers = {"idempotency-key": idempotency_key}
    if expected_version is not None:
        headers["if-match"] = f'"{_version(expected_version, "expected_version")}"'
    if if_match is not None:
        if not isinstance(if_match, str) or not _HEADER_SAFE.fullmatch(if_match):
            raise invalid_argument("if_match must be a valid ETag.")
        headers["if-match"] = if_match
    return headers


class Core:
    """State every resource group shares: the Project scope and the capture token signer."""

    def __init__(
        self,
        *,
        api_key: str | None,
        organization_id: str | None,
        project_id: str | None,
        socket_url: str,
    ) -> None:
        self.api_key = api_key
        self.socket_url = socket_url
        self.signer = CaptureTokenSigner(api_key) if api_key is not None else None
        self._root = (
            None
            if organization_id is None or project_id is None
            else self._path(organization_id, project_id)
        )

    @staticmethod
    def _path(organization_id: str, project_id: str) -> str:
        return f"/api/v2/organizations/{segment(organization_id, 'organizationId')}/projects/{segment(project_id, 'projectId')}"

    def root(self) -> Op[str]:
        """A Project key names its Project: look it up once. A failure is retried next time."""
        if self._root is None:
            reply = yield Request("GET", "/api/v2/runtime/project")
            if not reply.ok:
                raise refusal(reply)
            data = reply.data if isinstance(reply.data, dict) else {}
            organization_id = _scope_id(data.get("organizationId"))
            project_id = _scope_id(data.get("projectId"))
            if organization_id is None or project_id is None:
                raise _invalid()
            self._root = self._path(organization_id, project_id)
        return self._root

    def get(
        self,
        path: Callable[[str], str],
        query: dict[str, Any],
        parse: Callable[[Any], T],
        limit: int = MIB,
    ) -> Op[T]:
        root = yield from self.root()
        reply = yield Request("GET", path(root), query=query, limit=limit)
        if not reply.ok:
            raise refusal(reply)
        return parse(reply.data)

    def require_access_token(self) -> None:
        if self.api_key is not None:
            raise LearningError("FORBIDDEN", detail="This operation needs an access token.")

    @overload
    def write(
        self,
        method: _WriteMethod,
        path: Callable[[str], str],
        body: Any = None,
        headers: dict[str, str] | None = None,
        *,
        parse: Callable[[Any], T],
        idempotency_key: str | None = None,
        expected_version: int | None = None,
        if_match: str | None = None,
        request_limit: int = 100 * 1024,
        limit: int = MIB,
    ) -> Op[T]: ...

    @overload
    def write(
        self,
        method: _WriteMethod,
        path: Callable[[str], str],
        body: Any = None,
        headers: dict[str, str] | None = None,
        *,
        parse: None = None,
        idempotency_key: str | None = None,
        expected_version: int | None = None,
        if_match: str | None = None,
        request_limit: int = 100 * 1024,
        limit: int = MIB,
    ) -> Op[None]: ...

    def write(
        self,
        method: _WriteMethod,
        path: Callable[[str], str],
        body: Any = None,
        headers: dict[str, str] | None = None,
        *,
        parse: Callable[[Any], T] | None = None,
        idempotency_key: str | None = None,
        expected_version: int | None = None,
        if_match: str | None = None,
        request_limit: int = 100 * 1024,
        limit: int = MIB,
    ) -> Op[T | None]:
        try:
            encoded = (
                None
                if body is None
                else json.dumps(body, allow_nan=False, ensure_ascii=False, separators=(",", ":"))
            )
            if encoded is not None and _SURROGATE.search(encoded):
                raise ValueError("Unicode surrogate")
        except (TypeError, ValueError, OverflowError, RecursionError):
            raise invalid_argument("The request body must be JSON.") from None
        # Respect the route's JSON limit before a write can produce a misleading retry.
        if encoded is not None and (
            len(encoded) > request_limit or len(encoded.encode("utf-8")) > request_limit
        ):
            raise invalid_argument(f"The JSON request exceeds {request_limit // 1024} KiB.")
        if idempotency_key is not None:
            headers = {
                **(headers or {}),
                **write_headers(
                    idempotency_key,
                    expected_version=expected_version,
                    if_match=if_match,
                ),
            }
        root = yield from self.root()
        reply = yield Request(
            method,
            path(root),
            body=encoded,
            headers=headers or {},
            expect="none" if parse is None else "json",
            limit=limit,
        )
        if not reply.ok:
            raise refusal(reply)
        return None if parse is None else parse(reply.data)

    def lister(
        self,
        path: Callable[[str], str],
        query: Callable[[PageData[T] | None], dict[str, Any]],
        parse: Callable[[Any], PageData[T]],
        limit: int | None,
        size: int = MIB,
    ) -> Loader[T]:
        def load(cursor: str | None, first: PageData[T] | None) -> Op[PageData[T]]:
            return self.get(path, {**query(first), "cursor": cursor, "limit": limit}, parse, size)

        return load


# ---------------------------------------------------------------------------------------------


class CaptureOps:
    def __init__(self, core: Core) -> None:
        self._core = core

    def _join(
        self,
        trajectory_id: str,
        user_id: str,
        user_name: str | None,
        setup_test_id: str | None,
        learning_container_ids: Sequence[str] | None,
    ) -> Op[str]:
        body: dict[str, Any] = {"trajectoryId": trajectory_id, "endUserId": user_id}
        if user_name is not None:
            body["appUserName"] = user_name
        if setup_test_id is not None:
            body["setupTestId"] = setup_test_id
        if learning_container_ids is not None:
            body["learningContainerIds"] = list(learning_container_ids)
        reply = yield Request("POST", "/api/trajectories/join", body=json.dumps(body))
        if not reply.ok:
            raise refusal(reply)
        data = reply.data
        join_token = data.get("joinToken") if isinstance(data, dict) else None
        if (
            not isinstance(data, dict)
            or data.get("trajectoryId") != trajectory_id
            or not isinstance(join_token, str)
            or not re.fullmatch(r"[\x21-\x7e]{1,4096}", join_token)
        ):
            raise _invalid("The join reply is invalid.")
        return join_token

    def create_setup_outcome(
        self,
        *,
        user_id: str,
        capture_token: str,
        event_name: str,
        fields: Mapping[str, CaptureSetupField],
    ) -> Op[CaptureSetupOutcome]:
        signer = self._core.signer
        if signer is None:
            raise LearningError("FORBIDDEN", detail="Setup outcomes need a Project key.")
        _setup_event_name(event_name)
        _validate_capture_user_id(user_id)
        if (
            not isinstance(fields, Mapping)
            or len(fields) > 20
            or "seq" in fields
            or "learningSetupProofId" in fields
            or any(
                not isinstance(name, str)
                or not 1 <= _utf16_length(name) <= 64
                or not _valid_setup_field(value)
                for name, value in fields.items()
            )
        ):
            raise invalid_argument("Use up to 20 scalar outcome fields from the saved result.")
        payload = signer.verify(capture_token, user_id)
        if payload is None or payload.setup_test_digest is None:
            raise LearningError(
                "FORBIDDEN", detail="Use the signed capture token for this test user."
            )
        saved = dict(fields)
        reply = yield Request(
            "POST",
            "/api/trajectories/setup-events",
            body=json.dumps(
                {
                    "trajectoryId": payload.trajectory_id,
                    "endUserId": user_id,
                    "eventName": event_name,
                    "fields": saved,
                },
                allow_nan=False,
            ),
        )
        if not reply.ok:
            raise refusal(reply)
        proof_id = reply.data.get("proofId") if isinstance(reply.data, dict) else None
        if not isinstance(proof_id, str) or not _TEST_ID.fullmatch(proof_id):
            raise _invalid("The setup outcome reply is invalid.")
        return CaptureSetupOutcome(event_name, {**saved, "learningSetupProofId": proof_id})

    def create_token(
        self,
        user_id: str,
        user_name: str | None,
        setup_test_id: str | None,
        learning_container_ids: Sequence[str] | None,
        resume: str | None,
    ) -> Op[CaptureToken]:
        signer = self._core.signer
        if signer is None:
            raise LearningError(
                "FORBIDDEN",
                detail="Capture tokens need a Project key (api_key), not an access token.",
            )
        _validate_capture_user_id(user_id)
        if user_name is not None and (
            not isinstance(user_name, str)
            or not _EDGE_WHITESPACE.sub("", user_name)
            or _utf16_length(user_name) > 255
            or _SURROGATE.search(user_name)
        ):
            raise invalid_argument("Use a non-empty user_name of at most 255 characters.")
        if learning_container_ids is not None and (
            not isinstance(learning_container_ids, Sequence)
            or isinstance(learning_container_ids, str)
            or len(learning_container_ids) > 100
            or any(
                not isinstance(item, str) or len(item) > 64 or not _CONTAINER_ID.fullmatch(item)
                for item in learning_container_ids
            )
        ):
            raise invalid_argument("learning_container_ids must be a sequence of up to 100 IDs.")
        containers = sorted(set(learning_container_ids or ()))
        membership_digest = _b64url(
            hashlib.sha256(json.dumps(containers, separators=(",", ":")).encode()).digest()
        )
        setup_test_digest = (
            None
            if setup_test_id is None
            else _b64url(hashlib.sha256(_setup_id(setup_test_id).encode()).digest())
        )
        now = int(time.time() * 1000)
        previous = signer.verify(resume, user_id) if isinstance(resume, str) else None
        resumable = (
            previous is not None
            and previous.setup_test_digest == setup_test_digest
            and previous.membership_digest == membership_digest
            and now - previous.issued_at < _MAX_RESUME_AGE_MS
        )
        trajectory_id = previous.trajectory_id if previous and resumable else str(uuid.uuid4())
        try:
            join_token = yield from self._join(
                trajectory_id, user_id, user_name, setup_test_id, containers or None
            )
        except LearningError as error:
            stale = error.code in ("TRAJECTORY_CLOSED", "NOT_FOUND") or (
                error.code == "CONFLICT" and error.server_code == "TRAJECTORY_APP_USER_CONFLICT"
            )
            if not (resumable and stale):
                raise
            trajectory_id = str(uuid.uuid4())
            previous = None
            join_token = yield from self._join(
                trajectory_id, user_id, user_name, setup_test_id, containers or None
            )
        payload = CaptureTokenPayload(
            join_token=join_token,
            socket_url=self._core.socket_url,
            trajectory_id=trajectory_id,
            user=signer.user_digest(user_id),
            issued_at=previous.issued_at if previous and resumable else now,
            expires_at=now + _JOIN_TOKEN_TTL_MS,
            setup_test_digest=setup_test_digest,
            membership_digest=membership_digest,
        )
        return CaptureToken(
            token=signer.sign(payload),
            trajectory_id=trajectory_id,
            expires_at=datetime.fromtimestamp(payload.expires_at / 1000, tz=timezone.utc),
        )


def _revision_path(root: str, at: RevisionRef) -> str:
    if not isinstance(at, RevisionRef):
        raise invalid_argument("A revision is required.")
    return (
        f"{root}/learning/evidence/sources/{segment(at.source_id, 'source_id')}"
        f"/trajectories/{segment(at.trajectory_id, 'trajectory_id')}"
        f"/revisions/{segment(at.revision_id, 'revision_id')}"
    )


class EvidenceOps:
    def __init__(self, core: Core) -> None:
        self._core = core

    def submit(
        self,
        *,
        source_id: str,
        batch_id: str,
        trajectory_id: str,
        user_id: str,
        format: EvidenceFormat,
        content: str,
        gaps: Sequence[str] | None,
    ) -> Op[EvidenceReceipt]:
        for name, identifier in (
            ("source_id", source_id),
            ("trajectory_id", trajectory_id),
            ("batch_id", batch_id),
        ):
            if not isinstance(identifier, str) or not _EVIDENCE_ID.fullmatch(identifier):
                raise invalid_argument(f"{name} must be a valid evidence ID.")
        if (
            not isinstance(user_id, str)
            or not 1 <= _utf16_length(user_id) <= 1024
            or any(unicodedata.category(character) == "Cc" for character in user_id)
        ):
            raise invalid_argument(
                "user_id must have 1 to 1,024 characters and no control characters."
            )
        if format not in _EVIDENCE_FORMATS:
            raise invalid_argument("format must be a supported evidence format.")
        if not isinstance(content, str) or not content:
            raise invalid_argument("content must be non-empty, well-formed text.")
        try:
            data = content.encode("utf-8")
        except UnicodeEncodeError:
            raise invalid_argument("content must be non-empty, well-formed text.") from None
        body: dict[str, Any] = {
            "trajectoryId": trajectory_id,
            "endUserId": user_id,
            "format": format,
            "content": content,
        }
        if gaps is not None:
            if (
                not isinstance(gaps, Sequence)
                or isinstance(gaps, str)
                or len(gaps) > 64
                or any(
                    not isinstance(gap, str) or not 1 <= _utf16_length(gap) <= 256 for gap in gaps
                )
            ):
                raise invalid_argument("Pass up to 64 gaps of 1 to 256 characters each.")
            body["gaps"] = list(gaps)
        encoded = json.dumps(body, ensure_ascii=False, separators=(",", ":"))
        try:
            request_bytes = len(encoded.encode("utf-8"))
        except UnicodeEncodeError:
            raise invalid_argument("The request body must be well-formed text.") from None
        if len(data) > MIB or request_bytes > 3 * MIB:
            raise invalid_argument("content is over 1 MiB.")
        digest = hashlib.sha256(data).hexdigest()
        root = yield from self._core.root()
        reply = yield Request(
            "POST",
            f"{root}/learning/evidence/sources/{segment(source_id, 'source_id')}/batches",
            headers={"idempotency-key": batch_id},
            body=encoded,
        )
        if not reply.ok:
            raise refusal(reply)
        receipt = reply.data
        if (
            not isinstance(receipt, dict)
            or receipt.get("batchId") != batch_id
            or receipt.get("sourceId") != source_id
            or receipt.get("trajectoryId") != trajectory_id
            or not isinstance(receipt.get("revisionId"), str)
            or not receipt.get("revisionId")
            or not isinstance(receipt.get("eventCount"), int)
            or isinstance(receipt.get("eventCount"), bool)
            or receipt["eventCount"] < 1
            or receipt.get("sha256") != digest
        ):
            raise _invalid("The receipt does not match the batch.")
        return EvidenceReceipt(
            source_id=source_id,
            trajectory_id=trajectory_id,
            revision_id=receipt["revisionId"],
            batch_id=batch_id,
            event_count=receipt["eventCount"],
            sha256=digest,
        )

    def list_revisions(
        self, trajectory_id: str | None, thread_id: str | None, limit: int | None
    ) -> Loader[EvidenceRevision]:
        return self._core.lister(
            lambda root: f"{root}/learning/evidence/revisions",
            lambda _first: {"trajectoryId": trajectory_id, "threadId": thread_id},
            lambda data: _parse_page(data, _of(EvidenceRevision)),
            limit,
        )

    def get_revision(self, at: RevisionRef, include_metadata: bool) -> Op[EvidenceRevision]:
        return self._core.get(
            lambda root: _revision_path(root, at),
            {"limit": 1, "include": "metadata" if include_metadata else None},
            _of(EvidenceRevision),
        )

    def list_ranges(self, at: RevisionRef, limit: int | None) -> Loader[EvidenceRange]:
        return self._core.lister(
            lambda root: _revision_path(root, at),
            lambda _first: {},
            lambda data: _parse_page(data, _of(EvidenceRange), "ranges"),
            limit,
        )

    def list_events(self, at: RevisionRef, limit: int | None) -> Loader[EvidenceEvent]:
        return self._core.lister(
            lambda root: f"{_revision_path(root, at)}/events",
            lambda _first: {},
            lambda data: _parse_page(data, _of(EvidenceEvent)),
            limit,
            16 * MIB,
        )

    def get_event(self, at: RevisionRef, event_id: str) -> Op[EvidenceEventDetail]:
        return self._core.get(
            lambda root: f"{_revision_path(root, at)}/event",
            {"eventId": text(event_id, "event_id")},
            _of(EvidenceEventDetail),
            16 * MIB,
        )


class SourcesOps:
    def __init__(self, core: Core) -> None:
        self._core = core

    @staticmethod
    def _path(root: str, source_id: str | None = None) -> str:
        suffix = "" if source_id is None else f"/{segment(source_id, 'source_id')}"
        return f"{root}/learning/evidence/sources{suffix}"

    def list(self, limit: int | None) -> Loader[Source]:
        return self._core.lister(
            self._path,
            lambda _first: {},
            lambda data: _parse_page(data, _of(Source)),
            limit,
        )

    def get(self, source_id: str) -> Op[Source]:
        return self._core.get(lambda root: f"{self._path(root, source_id)}/health", {}, _of(Source))

    def set_access(
        self,
        source_id: str,
        access: SourceAccess,
        authority: Literal["contributor", "operator"],
    ) -> Op[None]:
        if access not in ("granted", "revoked"):
            raise invalid_argument('access must be "granted" or "revoked".')
        if authority not in ("contributor", "operator"):
            raise invalid_argument('authority must be "contributor" or "operator".')
        return self._core.write(
            "PUT",
            lambda root: self._path(root, source_id),
            {"access": access, "authority": authority},
        )


class UsersOps:
    def __init__(self, core: Core) -> None:
        self._core = core

    def erase(self, user_id: str, idempotency_key: str | None) -> Op[None]:
        key = idempotency_key if idempotency_key is not None else str(uuid.uuid4())
        if not isinstance(key, str) or not _HEADER_SAFE.fullmatch(key):
            raise invalid_argument("idempotency_key must be 1 to 128 visible ASCII characters.")
        return self._core.write(
            "DELETE",
            lambda root: f"{root}/learning/evidence/subjects/{segment(user_id, 'user_id')}",
            headers={"idempotency-key": key},
        )


def _workflow_body(
    name: str,
    description: str,
    outcome: str,
    origin: WorkflowOrigin,
    conditions: Sequence[str],
    human_decisions: Sequence[str],
    capabilities: Sequence[WorkflowCapability],
    source: RevisionRef | None,
) -> dict[str, Any]:
    body: dict[str, Any] = {
        "name": name,
        "description": description,
        "outcome": outcome,
        "origin": origin,
        "conditions": list(conditions),
        "humanDecisions": list(human_decisions),
        "capabilities": [
            {
                "name": capability.name,
                **({"guidance": capability.guidance} if capability.guidance is not None else {}),
                **(
                    {"capabilityRef": capability.capability_ref}
                    if capability.capability_ref is not None
                    else {}
                ),
            }
            for capability in capabilities
        ],
    }
    if source is not None:
        body["source"] = {
            "sourceId": source.source_id,
            "trajectoryId": source.trajectory_id,
            "revisionId": source.revision_id,
        }
    return body


class WorkflowsOps:
    def __init__(self, core: Core) -> None:
        self._core = core

    @staticmethod
    def _path(root: str, workflow_id: str | None = None) -> str:
        suffix = "" if workflow_id is None else f"/{segment(workflow_id, 'workflow_id')}"
        return f"{root}/learning/workflows{suffix}"

    def list(self, search: str | None, limit: int | None) -> Loader[Workflow]:
        return self._core.lister(
            self._path,
            lambda _first: {"q": search},
            lambda data: _parse_page(data, _of(Workflow)),
            limit,
            8 * MIB,
        )

    def get(self, workflow_id: str) -> Op[Workflow]:
        return self._core.get(lambda root: self._path(root, workflow_id), {}, _of(Workflow))

    def get_acceptance(self, workflow_id: str) -> Op[WorkflowAcceptance]:
        return self._core.get(
            lambda root: f"{self._path(root, workflow_id)}/acceptance",
            {},
            _of(WorkflowAcceptance),
        )

    def get_graph(self, workflow_id: str) -> Op[WorkflowGraph]:
        self._core.require_access_token()
        return self._core.get(
            lambda root: f"{self._path(root, workflow_id)}/graph",
            {},
            _of(WorkflowGraph),
            8 * MIB,
        )

    def list_attempts(
        self,
        workflow_id: str,
        inclusion: Literal["included", "excluded"] | None,
        start: str | datetime | None,
        end: str | datetime | None,
        limit: int | None,
    ) -> Loader[WorkflowAttempt]:
        query = {
            "inclusion": inclusion,
            **_time_range(start, end),
        }
        return self._core.lister(
            lambda root: f"{self._path(root, workflow_id)}/occurrences",
            lambda _first: query,
            lambda data: _parse_page(data, _of(WorkflowAttempt)),
            limit,
            16 * MIB,
        )

    def list_citations(self, workflow_id: str, limit: int | None) -> Loader[WorkflowCitation]:
        def parse(data: Any) -> PageData[WorkflowCitation]:
            page = _parse_page(data, _of(WorkflowCitation), "citations")
            source = data.get("source")
            page.extra["source"] = None if source is None else from_wire(RevisionRef, source)
            return page

        return self._core.lister(
            lambda root: f"{self._path(root, workflow_id)}/evidence",
            lambda _first: {},
            parse,
            limit,
        )

    def get_metrics(
        self,
        workflow_id: str,
        start: str | datetime | None,
        end: str | datetime | None,
        bucket: Literal["day"] | None,
    ) -> Op[WorkflowMetrics]:
        query = {
            **_time_range(start, end),
            "bucket": bucket,
        }
        return self._core.get(
            lambda root: f"{self._path(root, workflow_id)}/metrics",
            query,
            _of(WorkflowMetrics),
        )

    def create(
        self,
        *,
        name: str,
        description: str,
        outcome: str,
        origin: Literal["description", "recording"],
        conditions: Sequence[str],
        human_decisions: Sequence[str],
        capabilities: Sequence[WorkflowCapability],
        source: RevisionRef | None,
        workflow_id: str | None,
        idempotency_key: str,
    ) -> Op[WorkflowReceipt]:
        self._core.require_access_token()
        if origin not in ("description", "recording") or (origin == "recording") != (
            source is not None
        ):
            raise invalid_argument("Only a recording Workflow needs source evidence when created.")
        if any(capability.capability_ref is not None for capability in capabilities):
            raise invalid_argument("Omit capability_ref for a new Workflow.")
        body = _workflow_body(
            name,
            description,
            outcome,
            origin,
            conditions,
            human_decisions,
            capabilities,
            source,
        )
        if workflow_id is not None:
            body["workflowId"] = text(workflow_id, "workflow_id")
        return self._core.write(
            "POST",
            self._path,
            body,
            idempotency_key=idempotency_key,
            parse=_of(WorkflowReceipt),
        )

    def save(
        self,
        workflow_id: str,
        *,
        name: str,
        description: str,
        outcome: str,
        origin: WorkflowOrigin,
        conditions: Sequence[str],
        human_decisions: Sequence[str],
        capabilities: Sequence[WorkflowCapability],
        source: RevisionRef | None,
        expected_version: int,
        idempotency_key: str,
    ) -> Op[WorkflowReceipt]:
        self._core.require_access_token()
        if (origin == "discovered") != (source is not None):
            raise invalid_argument("Only a discovered Workflow needs source evidence when saved.")
        body = _workflow_body(
            name,
            description,
            outcome,
            origin,
            conditions,
            human_decisions,
            capabilities,
            source,
        )
        return self._core.write(
            "PUT",
            lambda root: self._path(root, workflow_id),
            body,
            idempotency_key=idempotency_key,
            expected_version=_version(expected_version, "expected_version", minimum=1),
            parse=_of(WorkflowReceipt),
        )

    def withdraw(self, workflow_id: str, expected_version: int, idempotency_key: str) -> Op[None]:
        self._core.require_access_token()
        return self._core.write(
            "DELETE",
            lambda root: self._path(root, workflow_id),
            expected_version=_version(expected_version, "expected_version", minimum=1),
            idempotency_key=idempotency_key,
        )

    def set_acceptance(
        self,
        workflow_id: str,
        acceptance: Literal["accepted", "dismissed"],
        expected_version: int,
        idempotency_key: str,
    ) -> Op[WorkflowReceipt]:
        self._core.require_access_token()
        return self._core.write(
            "PUT",
            lambda root: f"{self._path(root, workflow_id)}/acceptance",
            {"acceptance": acceptance},
            idempotency_key=idempotency_key,
            expected_version=_version(expected_version, "expected_version", minimum=1),
            parse=_of(WorkflowReceipt),
        )

    def merge(
        self,
        workflow_id: str,
        destination_workflow_id: str,
        expected_version: int,
        idempotency_key: str,
    ) -> Op[WorkflowReceipt]:
        self._core.require_access_token()
        return self._core.write(
            "POST",
            lambda root: f"{self._path(root, workflow_id)}/merges",
            {"destinationWorkflowId": text(destination_workflow_id, "destination_workflow_id")},
            idempotency_key=idempotency_key,
            expected_version=_version(expected_version, "expected_version", minimum=1),
            parse=_of(WorkflowReceipt),
        )


class AttemptsOps:
    def __init__(self, core: Core) -> None:
        self._core = core

    @staticmethod
    def _path(root: str, assessment_id: str, occurrence_id: str) -> str:
        return (
            f"{root}/learning/assessments/{segment(assessment_id, 'assessment_id')}"
            f"/occurrences/{segment(occurrence_id, 'occurrence_id')}/correction"
        )

    def get_correction(self, assessment_id: str, occurrence_id: str) -> Op[AttemptCorrection]:
        self._core.require_access_token()
        return self._core.get(
            lambda root: self._path(root, assessment_id, occurrence_id),
            {},
            _of(AttemptCorrection),
        )

    def correct(
        self,
        assessment_id: str,
        occurrence_id: str,
        *,
        completion: Completion,
        correction: Correction,
        included: bool,
        reason: str,
        expected_version: int,
        idempotency_key: str,
    ) -> Op[AttemptCorrectionReceipt]:
        self._core.require_access_token()
        return self._core.write(
            "PUT",
            lambda root: self._path(root, assessment_id, occurrence_id),
            {
                "completion": completion,
                "correction": correction,
                "included": included,
                "reason": reason,
            },
            idempotency_key=idempotency_key,
            expected_version=_version(expected_version, "expected_version"),
            parse=_of(AttemptCorrectionReceipt),
        )


class InsightsOps:
    def __init__(self, core: Core) -> None:
        self._core = core

    def list(self, workflow_id: str | None, limit: int | None) -> Loader[Insight]:
        # The server binds a cursor to the filter and limit, so every page sends the same ones.
        return self._core.lister(
            lambda root: f"{root}/learning/insights",
            lambda _first: {"workflowId": workflow_id},
            lambda data: _parse_page(data, _of(Insight)),
            limit,
        )


class InboxOps:
    def __init__(self, core: Core) -> None:
        self._core = core

    @staticmethod
    def _path(root: str, lineage_id: str | None = None) -> str:
        suffix = "" if lineage_id is None else f"/{segment(lineage_id, 'lineage_id')}"
        return f"{root}/learning/insight-inbox{suffix}"

    @staticmethod
    def _filters(workflow_id: str | None, unassigned: bool) -> dict[str, str | None]:
        if workflow_id is not None and unassigned:
            raise invalid_argument("Choose workflow_id or unassigned.")
        return {"workflowId": workflow_id, "unassigned": "true" if unassigned else None}

    def list(
        self,
        workflow_id: str | None,
        unassigned: bool,
        unread_only: bool,
        limit: int | None,
    ) -> Loader[InboxInsight]:
        self._core.require_access_token()
        query = {
            **self._filters(workflow_id, unassigned),
            "unreadOnly": "true" if unread_only else None,
        }
        return self._core.lister(
            self._path,
            lambda _first: query,
            lambda data: _parse_page(data, _of(InboxInsight)),
            limit,
        )

    def get(self, lineage_id: str) -> Op[InboxInsightDetail]:
        self._core.require_access_token()
        return self._core.get(
            lambda root: self._path(root, lineage_id), {}, _of(InboxInsightDetail)
        )

    def get_counts(self, workflow_id: str | None, unassigned: bool) -> Op[InsightInboxCounts]:
        self._core.require_access_token()
        return self._core.get(
            lambda root: f"{self._path(root)}/counts",
            self._filters(workflow_id, unassigned),
            _of(InsightInboxCounts),
        )

    def get_read_state(self, lineage_id: str) -> Op[InsightReadState]:
        self._core.require_access_token()
        return self._core.get(
            lambda root: f"{self._path(root, lineage_id)}/read-state",
            {},
            _of(InsightReadState),
        )

    def set_read_state(
        self, lineage_id: str, read: bool, if_match: str, idempotency_key: str
    ) -> Op[InsightReadState]:
        self._core.require_access_token()
        if not isinstance(if_match, str) or not re.fullmatch(r'"[a-f0-9]{64}"', if_match):
            raise invalid_argument("Use the etag from the current Insight read state.")
        return self._core.write(
            "PUT",
            lambda root: f"{self._path(root, lineage_id)}/read-state",
            {"read": read},
            idempotency_key=idempotency_key,
            if_match=if_match,
            parse=_of(InsightReadState),
        )


def _skill_files(value: Any) -> bool:
    return isinstance(value, dict) and all(isinstance(content, str) for content in value.values())


class SkillsOps:
    def __init__(self, core: Core) -> None:
        self._core = core

    @staticmethod
    def _path(root: str, workflow_id: str) -> str:
        return f"{root}/learning/workflows/{segment(workflow_id, 'workflow_id')}"

    def get_draft(self, workflow_id: str) -> Op[SkillDraft]:
        def parse(data: Any) -> SkillDraft:
            draft = from_wire(SkillDraft, data)
            digest = draft.files_digest
            if (
                draft.workflow_id != workflow_id
                or type(draft.version) is not int
                or draft.version < 0
                or not _skill_files(draft.files)
                or (
                    digest is not None
                    and (not isinstance(digest, str) or not _SHA256.fullmatch(digest))
                )
            ):
                raise _invalid()
            return draft

        return self._core.get(
            lambda root: f"{self._path(root, workflow_id)}/skill", {}, parse, 16 * MIB
        )

    def list_drafts(self, known: Sequence[SkillDraftMarker]) -> Loader[SkillDraftSummary]:
        self._core.require_access_token()
        if len(known) > 32:
            raise invalid_argument("Pass up to 32 Skill draft markers.")
        markers = [
            {
                "workflowId": marker.workflow_id,
                "version": marker.version,
                "durableSeq": marker.durable_seq,
            }
            for marker in known
        ]

        def load(
            cursor: str | None, _first: PageData[SkillDraftSummary] | None
        ) -> Op[PageData[SkillDraftSummary]]:
            body = {
                "known": markers,
                **({"cursor": cursor} if cursor is not None else {}),
            }
            return self._core.write(
                "POST",
                lambda root: f"{root}/learning/skill-draft-queries",
                body,
                parse=lambda data: _parse_page(data, _of(SkillDraftSummary)),
                limit=8 * MIB,
            )

        return load

    def get_checkpoint(
        self, workflow_id: str, version: int, files_digest: str
    ) -> Op[SkillCheckpoint]:
        _version(version, minimum=1)
        if not isinstance(files_digest, str) or not _SHA256.fullmatch(files_digest):
            raise invalid_argument("files_digest must be a lowercase SHA-256 digest.")

        def parse(data: Any) -> SkillCheckpoint:
            checkpoint = from_wire(SkillCheckpoint, data)
            if (
                checkpoint.workflow_id != workflow_id
                or type(checkpoint.version) is not int
                or checkpoint.version != version
                or checkpoint.files_digest != files_digest
                or not _skill_files(checkpoint.files)
                or not isinstance(checkpoint.reviewer_id, str)
            ):
                raise _invalid()
            return checkpoint

        return self._core.get(
            lambda root: f"{self._path(root, workflow_id)}/checkpoints/{version}",
            {"filesDigest": files_digest},
            parse,
            16 * MIB,
        )

    def list_changes(self, workflow_id: str, limit: int | None) -> Loader[SkillChange]:
        self._core.require_access_token()
        return self._core.lister(
            lambda root: f"{self._path(root, workflow_id)}/skill/changes",
            lambda _first: {},
            lambda data: _parse_page(data, _of(SkillChange)),
            limit,
        )

    def get_change(self, workflow_id: str, change_id: str) -> Op[SkillChangeDetail]:
        self._core.require_access_token()
        return self._core.get(
            lambda root: (
                f"{self._path(root, workflow_id)}/skill/changes/{segment(change_id, 'change_id')}"
            ),
            {},
            _of(SkillChangeDetail),
            32 * MIB,
        )

    def save(
        self,
        draft: SkillDraft,
        edits: Mapping[str, str],
        idempotency_key: str,
    ) -> Op[SkillEditReceipt]:
        self._core.require_access_token()
        if not isinstance(draft, SkillDraft) or not edits or not _skill_files(dict(edits)):
            raise invalid_argument("Supply the reviewed draft and at least one file edit.")
        return self._core.write(
            "PUT",
            lambda root: f"{self._path(root, draft.workflow_id)}/skill",
            {"files": {**draft.files, **edits}},
            idempotency_key=idempotency_key,
            expected_version=_version(draft.version, "expected_version"),
            parse=_of(SkillEditReceipt),
        )

    def recover(
        self,
        workflow_id: str,
        change_id: str,
        action: Literal["undo", "restore"],
        expected_version: int,
        idempotency_key: str,
    ) -> Op[SkillEditReceipt]:
        self._core.require_access_token()
        return self._core.write(
            "POST",
            lambda root: f"{self._path(root, workflow_id)}/skill/revisions",
            {"changeId": change_id, "action": action},
            idempotency_key=idempotency_key,
            expected_version=_version(expected_version, "expected_version"),
            parse=_of(SkillEditReceipt),
        )


class GraphOps:
    def __init__(self, core: Core) -> None:
        self._core = core

    def list(self, revision: int | None, limit: int | None) -> Loader[GraphEntry]:
        def parse(data: Any) -> PageData[GraphEntry]:
            page = _parse_page(data, _of(GraphEntry), "entries")
            found = data.get("revision")
            if not isinstance(found, int) or isinstance(found, bool):
                raise _invalid()
            page.extra["revision"] = found
            return page

        return self._core.lister(
            lambda root: f"{root}/learning/project-graph",
            # Every page of one walk reads the first page's revision.
            lambda first: {
                "revision": revision
                if revision is not None or first is None
                else first.extra["revision"]
            },
            parse,
            limit,
            4 * MIB,
        )


class TrajectoriesOps:
    def __init__(self, core: Core) -> None:
        self._core = core

    @staticmethod
    def _path(root: str, trajectory_id: str | None = None) -> str:
        suffix = "" if trajectory_id is None else f"/{segment(trajectory_id, 'trajectory_id')}"
        return f"{root}/trajectories{suffix}"

    def list(
        self,
        *,
        closed: bool | None,
        search: str | None,
        workflow_id: str | None,
        eval_suite_id: str | None,
        outcome: str | None,
        start: str | datetime | None,
        end: str | datetime | None,
        limit: int | None,
    ) -> Loader[Trajectory]:
        if eval_suite_id is not None:
            self._core.require_access_token()
        query = {
            "closed": "true" if closed else None,
            "search": search,
            "workflowId": workflow_id,
            "evalSuiteId": eval_suite_id,
            "outcome": outcome,
            **_time_range(start, end),
        }
        return self._core.lister(
            self._path,
            lambda _first: query,
            lambda data: _parse_page(data, _of(Trajectory)),
            limit,
        )

    def get(self, trajectory_id: str) -> Op[Trajectory]:
        return self._core.get(lambda root: self._path(root, trajectory_id), {}, _of(Trajectory))

    def get_setup_event(self, setup_test_id: str, event_name: str) -> Op[TrajectoryEvent | None]:
        self._core.require_access_token()
        validated = _setup_id(setup_test_id)

        def parse(data: Any) -> TrajectoryEvent | None:
            if not isinstance(data, dict) or "record" not in data:
                raise _invalid()
            return None if data["record"] is None else from_wire(TrajectoryEvent, data["record"])

        return self._core.get(
            lambda root: f"{root}/trajectory-setup-tests/{validated}",
            {"eventName": _setup_event_name(event_name)},
            parse,
            16 * MIB,
        )

    def list_events(
        self,
        trajectory_id: str,
        order: Literal["asc", "desc"] | None,
        limit: int | None,
        through: str | None,
    ) -> Loader[TrajectoryEvent]:
        def parse(data: Any) -> PageData[TrajectoryEvent]:
            page = _parse_page(data, _of(TrajectoryEvent), "records")
            fence = data.get("throughCursor")
            has_more = data.get("hasMore")
            if (
                "throughCursor" not in data
                or not (fence is None or isinstance(fence, str))
                or not isinstance(has_more, bool)
                or (has_more and (not page.next_cursor or not fence))
            ):
                raise _invalid()
            # The server keeps a cursor after the last history page. Drop it so a walk ends.
            if not has_more:
                page.next_cursor = None
            page.extra["through"] = fence
            return page

        return self._core.lister(
            lambda root: f"{self._path(root, trajectory_id)}/events",
            lambda first: {
                "mode": "history",
                "order": order,
                "through": through
                if through is not None or first is None
                else first.extra.get("through"),
            },
            parse,
            limit,
            16 * MIB,
        )

    def get_atif(self, trajectory_id: str) -> Op[TrajectoryAtif]:
        def parse(data: Any) -> TrajectoryAtif:
            bundles = data.get("bundles") if isinstance(data, dict) else None
            if (
                not isinstance(bundles, list)
                or len(bundles) > 32
                or not all(
                    isinstance(bundle, dict)
                    and isinstance(bundle.get("trajectory"), dict)
                    and isinstance(bundle.get("receipt"), dict)
                    for bundle in bundles
                )
            ):
                raise _invalid()
            return TrajectoryAtif(bundles=bundles)

        return self._core.get(
            lambda root: self._path(root, trajectory_id),
            {"format": "atif"},
            parse,
            9 * MIB,
        )
