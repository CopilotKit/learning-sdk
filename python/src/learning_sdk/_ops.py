"""Every SDK call, written once as a generator that yields requests and receives replies.

The sync client runs these with an httpx.Client and the async client with an httpx.AsyncClient,
so both behave the same.
"""

from __future__ import annotations

import hashlib
import json
import re
import time
import uuid
from collections.abc import Callable, Generator, Sequence
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Generic, Literal, TypeVar

from ._errors import LearningError
from ._http import Reply, Request, invalid_argument, refusal, segment, text
from ._token import CaptureTokenPayload, CaptureTokenSigner
from ._types import (
    CaptureToken,
    EvidenceEvent,
    EvidenceFormat,
    EvidenceRange,
    EvidenceReceipt,
    EvidenceRevision,
    GraphEntry,
    Insight,
    RevisionRef,
    Skill,
    SkillCheckpoint,
    Source,
    SourceAccess,
    Trajectory,
    TrajectoryAtif,
    TrajectoryEvent,
    Workflow,
    WorkflowCitation,
    WorkflowMetrics,
    WorkflowOccurrence,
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


def _invalid(detail: str | None = None) -> LearningError:
    return LearningError("INVALID_RESPONSE", detail=detail)


@dataclass
class PageData(Generic[T]):
    items: list[T]
    next_cursor: str | None
    extra: dict[str, Any] = field(default_factory=dict)


Loader = Callable[[str | None, "PageData[T] | None"], Op["PageData[T]"]]


def _parse_page(data: Any, item: Callable[[Any], T], key: str = "items") -> PageData[T]:
    if not isinstance(data, dict):
        raise _invalid()
    items = data.get(key)
    cursor = data.get("nextCursor")
    if not isinstance(items, list) or not (cursor is None or isinstance(cursor, str)):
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


def _scope_id(value: Any) -> str | None:
    if isinstance(value, int) and not isinstance(value, bool):
        value = str(value)
    return value if isinstance(value, str) and _SCOPE_ID.fullmatch(value) else None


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

    def write(
        self,
        method: Literal["PUT", "DELETE"],
        path: Callable[[str], str],
        body: Any = None,
        headers: dict[str, str] | None = None,
    ) -> Op[None]:
        root = yield from self.root()
        reply = yield Request(
            method,
            path(root),
            body=None if body is None else json.dumps(body),
            headers=headers or {},
            expect="none",
        )
        if not reply.ok:
            raise refusal(reply)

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
        learning_space_ids: Sequence[str] | None,
    ) -> Op[str]:
        body: dict[str, Any] = {"trajectoryId": trajectory_id, "endUserId": user_id}
        if user_name is not None:
            body["appUserName"] = user_name
        if learning_space_ids is not None:
            body["learningContainerIds"] = list(learning_space_ids)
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

    def create_token(
        self,
        user_id: str,
        user_name: str | None,
        learning_space_ids: Sequence[str] | None,
        resume: str | None,
    ) -> Op[CaptureToken]:
        signer = self._core.signer
        if signer is None:
            raise LearningError(
                "FORBIDDEN",
                detail="Capture tokens need a Project key (api_key), not an access token.",
            )
        if not isinstance(user_id, str) or not user_id.strip():
            raise invalid_argument("user_id is required.")
        if learning_space_ids is not None and (
            isinstance(learning_space_ids, str)
            or any(not isinstance(item, str) or not item for item in learning_space_ids)
        ):
            raise invalid_argument("learning_space_ids must be a list of IDs.")
        now = int(time.time() * 1000)
        previous = signer.verify(resume, user_id) if isinstance(resume, str) else None
        resumable = previous is not None and now - previous.issued_at < _MAX_RESUME_AGE_MS
        trajectory_id = previous.trajectory_id if previous and resumable else str(uuid.uuid4())
        try:
            join_token = yield from self._join(
                trajectory_id, user_id, user_name, learning_space_ids
            )
        except LearningError as error:
            stale = error.code in ("TRAJECTORY_CLOSED", "NOT_FOUND") or (
                error.code == "CONFLICT" and error.server_code == "TRAJECTORY_APP_USER_CONFLICT"
            )
            if not (resumable and stale):
                raise
            trajectory_id = str(uuid.uuid4())
            join_token = yield from self._join(
                trajectory_id, user_id, user_name, learning_space_ids
            )
        payload = CaptureTokenPayload(
            join_token=join_token,
            socket_url=self._core.socket_url,
            trajectory_id=trajectory_id,
            user=signer.user_digest(user_id),
            issued_at=previous.issued_at if previous and resumable else now,
            expires_at=now + _JOIN_TOKEN_TTL_MS,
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
        text(source_id, "source_id")
        text(trajectory_id, "trajectory_id")
        text(user_id, "user_id")
        text(format, "format")
        if not isinstance(batch_id, str) or not _HEADER_SAFE.fullmatch(batch_id):
            raise invalid_argument("batch_id must be 1 to 128 visible ASCII characters.")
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
            body["gaps"] = list(gaps)
        encoded = json.dumps(body, ensure_ascii=False)
        if len(data) > MIB or len(encoded.encode("utf-8")) > 3 * MIB:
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

    def get_revision(self, at: RevisionRef) -> Op[EvidenceRevision]:
        return self._core.get(
            lambda root: _revision_path(root, at), {"limit": 1}, _of(EvidenceRevision)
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

    def get_event(self, at: RevisionRef, event_id: str) -> Op[EvidenceEvent]:
        return self._core.get(
            lambda root: f"{_revision_path(root, at)}/event",
            {"eventId": text(event_id, "event_id")},
            _of(EvidenceEvent),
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
            self._path, lambda _first: {}, lambda data: _parse_page(data, _of(Source)), limit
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


class WorkflowsOps:
    def __init__(self, core: Core) -> None:
        self._core = core

    @staticmethod
    def _path(root: str, workflow_id: str | None = None) -> str:
        suffix = "" if workflow_id is None else f"/{segment(workflow_id, 'workflow_id')}"
        return f"{root}/learning/workflows{suffix}"

    def list(self, limit: int | None) -> Loader[Workflow]:
        return self._core.lister(
            self._path, lambda _first: {}, lambda data: _parse_page(data, _of(Workflow)), limit
        )

    def get(self, workflow_id: str) -> Op[Workflow]:
        return self._core.get(lambda root: self._path(root, workflow_id), {}, _of(Workflow))

    def list_occurrences(self, workflow_id: str, limit: int | None) -> Loader[WorkflowOccurrence]:
        return self._core.lister(
            lambda root: f"{self._path(root, workflow_id)}/occurrences",
            lambda _first: {},
            lambda data: _parse_page(data, _of(WorkflowOccurrence)),
            limit,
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
            "start": _timestamp(start, "start"),
            "end": _timestamp(end, "end"),
            "bucket": bucket,
        }
        return self._core.get(
            lambda root: f"{self._path(root, workflow_id)}/metrics", query, _of(WorkflowMetrics)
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


class SkillsOps:
    def __init__(self, core: Core) -> None:
        self._core = core

    @staticmethod
    def _path(root: str, workflow_id: str) -> str:
        return f"{root}/learning/workflows/{segment(workflow_id, 'workflow_id')}"

    def get(self, workflow_id: str) -> Op[Skill]:
        return self._core.get(
            lambda root: f"{self._path(root, workflow_id)}/skill", {}, _of(Skill), 16 * MIB
        )

    def get_checkpoint(
        self, workflow_id: str, version: int, files_digest: str
    ) -> Op[SkillCheckpoint]:
        if not isinstance(version, int) or isinstance(version, bool) or version < 0:
            raise invalid_argument("version must be a whole number.")
        text(files_digest, "files_digest")
        return self._core.get(
            lambda root: f"{self._path(root, workflow_id)}/checkpoints/{version}",
            {"filesDigest": files_digest},
            _of(SkillCheckpoint),
            16 * MIB,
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
        query = {
            "closed": "true" if closed else None,
            "search": search,
            "workflowId": workflow_id,
            "evalSuiteId": eval_suite_id,
            "outcome": outcome,
            "start": _timestamp(start, "start"),
            "end": _timestamp(end, "end"),
        }
        return self._core.lister(
            self._path, lambda _first: query, lambda data: _parse_page(data, _of(Trajectory)), limit
        )

    def get(self, trajectory_id: str) -> Op[Trajectory]:
        return self._core.get(lambda root: self._path(root, trajectory_id), {}, _of(Trajectory))

    def list_events(
        self, trajectory_id: str, order: Literal["asc", "desc"] | None, limit: int | None
    ) -> Loader[TrajectoryEvent]:
        def parse(data: Any) -> PageData[TrajectoryEvent]:
            page = _parse_page(data, _of(TrajectoryEvent), "records")
            through = data.get("throughCursor")
            has_more = data.get("hasMore")
            if not (through is None or isinstance(through, str)) or not isinstance(has_more, bool):
                raise _invalid()
            # The server keeps a cursor after the last history page. Drop it so a walk ends.
            if not has_more:
                page.next_cursor = None
            page.extra["through"] = through
            return page

        return self._core.lister(
            lambda root: f"{self._path(root, trajectory_id)}/events",
            lambda first: {
                "mode": "history",
                "order": order,
                "through": None if first is None else first.extra.get("through"),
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
            lambda root: self._path(root, trajectory_id), {"format": "atif"}, parse, 9 * MIB
        )
