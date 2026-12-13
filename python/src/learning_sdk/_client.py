from __future__ import annotations

import re
import warnings
from collections.abc import Mapping, Sequence
from datetime import datetime
from typing import Literal

import httpx

from ._delivery import (
    AsyncDestinations,
    AsyncReleases,
    AsyncRuntime,
    AsyncSettings,
    Destinations,
    Releases,
    Runtime,
    Settings,
)
from ._errors import LearningError
from ._evals import AsyncEvals, Evals
from ._http import (
    AsyncTokenSource,
    AsyncTransport,
    SyncTransport,
    TokenSource,
    endpoint,
)
from ._ops import (
    MANAGED_API_URL,
    MANAGED_WS_URL,
    AttemptsOps,
    CaptureOps,
    Core,
    EvidenceOps,
    GraphOps,
    InboxOps,
    InsightsOps,
    SkillsOps,
    SourcesOps,
    TrajectoriesOps,
    UsersOps,
    WorkflowsOps,
)
from ._recordings import AsyncOperations, AsyncRecordings, Operations, Recordings
from ._resources import AsyncPageRequest, Page, _Async, _Sync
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
)

_Outcome = Literal["complete", "incomplete", "unknown", "unassessed"]


# ---------------------------------------------------------------------------------------------
# Configuration


def _configure(
    api_key: str | None,
    access_token: object,
    organization_id: str | None,
    project_id: str | None,
    api_url: str | None,
    ws_url: str | None,
    timeout: float,
) -> tuple[str, Core]:
    if (api_key is None) == (access_token is None):
        raise LearningError(
            "INVALID_CONFIG", detail="Pass exactly one of api_key and access_token."
        )
    if api_key is not None and (
        not isinstance(api_key, str) or not re.fullmatch(r"[\x21-\x7e]+", api_key)
    ):
        raise LearningError("INVALID_CONFIG", detail="The API key is invalid.")
    if (organization_id is None) != (project_id is None):
        raise LearningError(
            "INVALID_CONFIG",
            detail="Pass both organization_id and project_id, or neither.",
        )
    if any(value in ("", ".", "..") for value in (organization_id, project_id)):
        raise LearningError("INVALID_CONFIG", detail="Use valid organization_id and project_id.")
    if access_token is not None and organization_id is None:
        raise LearningError(
            "INVALID_CONFIG",
            detail="An access token needs organization_id and project_id.",
        )
    if (api_url is None) != (ws_url is None):
        warnings.warn(
            "Only one of api_url and ws_url is set. They are separate deployments, so the other "
            "still points at managed Intelligence.",
            stacklevel=3,
        )
    base = endpoint(api_url or MANAGED_API_URL, websocket=False)
    socket = endpoint(ws_url or MANAGED_WS_URL, websocket=True)
    if base is None:
        raise LearningError("INVALID_CONFIG", detail="api_url is not a safe URL.")
    if socket is None:
        raise LearningError("INVALID_CONFIG", detail="ws_url is not a safe URL.")
    if not isinstance(timeout, (int, float)) or timeout <= 0:
        raise LearningError("INVALID_CONFIG", detail="timeout must be positive.")
    core = Core(
        api_key=api_key,
        organization_id=organization_id,
        project_id=project_id,
        socket_url=f"{socket}/client",
    )
    return base, core


# ---------------------------------------------------------------------------------------------
# Sync client


class Capture(_Sync):
    def __init__(self, transport: SyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = CaptureOps(core)

    def create_token(
        self,
        *,
        user_id: str,
        user_name: str | None = None,
        setup_test_id: str | None = None,
        learning_container_ids: Sequence[str] | None = None,
        resume: str | None = None,
    ) -> CaptureToken:
        """Mint a capture token for one of your app's users, from your verified session.

        Pass the browser's previous token as ``resume`` to continue its Trajectory. When that
        Trajectory has closed, or the token is not one this server minted for this user, a new
        Trajectory starts.
        """
        return self._call(
            self._ops.create_token(
                user_id, user_name, setup_test_id, learning_container_ids, resume
            )
        )

    def create_setup_outcome(
        self,
        *,
        user_id: str,
        capture_token: str,
        event_name: str,
        fields: Mapping[str, CaptureSetupField],
    ) -> CaptureSetupOutcome:
        """Register the saved outcome for this Desktop setup capture."""
        return self._call(
            self._ops.create_setup_outcome(
                user_id=user_id,
                capture_token=capture_token,
                event_name=event_name,
                fields=fields,
            )
        )


class Evidence(_Sync):
    def __init__(self, transport: SyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = EvidenceOps(core)

    def submit(
        self,
        *,
        source_id: str,
        batch_id: str,
        trajectory_id: str,
        user_id: str,
        format: EvidenceFormat,
        content: str,
        gaps: Sequence[str] | None = None,
    ) -> EvidenceReceipt:
        """Submit one redacted file. Retry a ``retryable`` error with the same batch ID and bytes."""
        return self._call(
            self._ops.submit(
                source_id=source_id,
                batch_id=batch_id,
                trajectory_id=trajectory_id,
                user_id=user_id,
                format=format,
                content=content,
                gaps=gaps,
            )
        )

    def list_revisions(
        self,
        *,
        trajectory_id: str | None = None,
        thread_id: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> Page[EvidenceRevision]:
        return self._page(self._ops.list_revisions(trajectory_id, thread_id, limit), cursor)

    def get_revision(
        self, revision: RevisionRef, *, include_metadata: bool = False
    ) -> EvidenceRevision:
        return self._call(self._ops.get_revision(revision, include_metadata))

    def list_ranges(
        self,
        revision: RevisionRef,
        *,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> Page[EvidenceRange]:
        return self._page(self._ops.list_ranges(revision, limit), cursor)

    def list_events(
        self,
        revision: RevisionRef,
        *,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> Page[EvidenceEvent]:
        return self._page(self._ops.list_events(revision, limit), cursor)

    def get_event(self, revision: RevisionRef, event_id: str) -> EvidenceEventDetail:
        return self._call(self._ops.get_event(revision, event_id))


class Sources(_Sync):
    def __init__(self, transport: SyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = SourcesOps(core)

    def list(self, *, limit: int | None = None, cursor: str | None = None) -> Page[Source]:
        return self._page(self._ops.list(limit), cursor)

    def get(self, source_id: str) -> Source:
        return self._call(self._ops.get(source_id))

    def set_access(
        self,
        source_id: str,
        *,
        access: SourceAccess,
        authority: Literal["contributor", "operator"],
    ) -> None:
        """``authority="contributor"`` records the contributor's consent; ``"operator"`` is the
        Project operator's switch. Both apply independently."""
        self._call(self._ops.set_access(source_id, access, authority))


class Users(_Sync):
    def __init__(self, transport: SyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = UsersOps(core)

    def erase(self, user_id: str, *, idempotency_key: str | None = None) -> None:
        """Erase everything Learning holds about one of your app's users."""
        self._call(self._ops.erase(user_id, idempotency_key))


class Workflows(_Sync):
    def __init__(self, transport: SyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = WorkflowsOps(core)

    def list(
        self,
        *,
        search: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> Page[Workflow]:
        return self._page(self._ops.list(search, limit), cursor)

    def get(self, workflow_id: str) -> Workflow:
        return self._call(self._ops.get(workflow_id))

    def get_acceptance(self, workflow_id: str) -> WorkflowAcceptance:
        return self._call(self._ops.get_acceptance(workflow_id))

    def get_graph(self, workflow_id: str) -> WorkflowGraph:
        return self._call(self._ops.get_graph(workflow_id))

    def list_attempts(
        self,
        workflow_id: str,
        *,
        inclusion: Literal["included", "excluded"] | None = None,
        start: str | datetime | None = None,
        end: str | datetime | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> Page[WorkflowAttempt]:
        return self._page(
            self._ops.list_attempts(workflow_id, inclusion, start, end, limit), cursor
        )

    def list_citations(
        self, workflow_id: str, *, limit: int | None = None, cursor: str | None = None
    ) -> Page[WorkflowCitation]:
        return self._page(self._ops.list_citations(workflow_id, limit), cursor)

    def get_metrics(
        self,
        workflow_id: str,
        *,
        start: str | datetime | None = None,
        end: str | datetime | None = None,
        bucket: Literal["day"] | None = None,
    ) -> WorkflowMetrics:
        return self._call(self._ops.get_metrics(workflow_id, start, end, bucket))

    def create(
        self,
        *,
        name: str,
        description: str,
        outcome: str,
        idempotency_key: str,
        origin: Literal["description", "recording"] = "description",
        conditions: Sequence[str] = (),
        human_decisions: Sequence[str] = (),
        capabilities: Sequence[WorkflowCapability] = (),
        source: RevisionRef | None = None,
        workflow_id: str | None = None,
    ) -> WorkflowReceipt:
        return self._call(
            self._ops.create(
                name=name,
                description=description,
                outcome=outcome,
                origin=origin,
                conditions=conditions,
                human_decisions=human_decisions,
                capabilities=capabilities,
                source=source,
                workflow_id=workflow_id,
                idempotency_key=idempotency_key,
            )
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
        expected_version: int,
        idempotency_key: str,
        source: RevisionRef | None = None,
    ) -> WorkflowReceipt:
        return self._call(
            self._ops.save(
                workflow_id,
                name=name,
                description=description,
                outcome=outcome,
                origin=origin,
                conditions=conditions,
                human_decisions=human_decisions,
                capabilities=capabilities,
                source=source,
                expected_version=expected_version,
                idempotency_key=idempotency_key,
            )
        )

    def withdraw(self, workflow_id: str, *, expected_version: int, idempotency_key: str) -> None:
        self._call(self._ops.withdraw(workflow_id, expected_version, idempotency_key))

    def set_acceptance(
        self,
        workflow_id: str,
        *,
        acceptance: Literal["accepted", "dismissed"],
        expected_version: int,
        idempotency_key: str,
    ) -> WorkflowReceipt:
        return self._call(
            self._ops.set_acceptance(workflow_id, acceptance, expected_version, idempotency_key)
        )

    def merge(
        self,
        workflow_id: str,
        *,
        destination_workflow_id: str,
        expected_version: int,
        idempotency_key: str,
    ) -> WorkflowReceipt:
        return self._call(
            self._ops.merge(workflow_id, destination_workflow_id, expected_version, idempotency_key)
        )


class Attempts(_Sync):
    def __init__(self, transport: SyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = AttemptsOps(core)

    def get_correction(self, assessment_id: str, occurrence_id: str) -> AttemptCorrection:
        return self._call(self._ops.get_correction(assessment_id, occurrence_id))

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
    ) -> AttemptCorrectionReceipt:
        return self._call(
            self._ops.correct(
                assessment_id,
                occurrence_id,
                completion=completion,
                correction=correction,
                included=included,
                reason=reason,
                expected_version=expected_version,
                idempotency_key=idempotency_key,
            )
        )


class Insights(_Sync):
    def __init__(self, transport: SyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = InsightsOps(core)

    def list(
        self,
        *,
        workflow_id: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> Page[Insight]:
        return self._page(self._ops.list(workflow_id, limit), cursor)


class Inbox(_Sync):
    def __init__(self, transport: SyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = InboxOps(core)

    def list(
        self,
        *,
        workflow_id: str | None = None,
        unassigned: bool = False,
        unread_only: bool = False,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> Page[InboxInsight]:
        return self._page(self._ops.list(workflow_id, unassigned, unread_only, limit), cursor)

    def get(self, lineage_id: str) -> InboxInsightDetail:
        return self._call(self._ops.get(lineage_id))

    def get_counts(
        self, *, workflow_id: str | None = None, unassigned: bool = False
    ) -> InsightInboxCounts:
        return self._call(self._ops.get_counts(workflow_id, unassigned))

    def get_read_state(self, lineage_id: str) -> InsightReadState:
        return self._call(self._ops.get_read_state(lineage_id))

    def set_read_state(
        self, lineage_id: str, *, read: bool, if_match: str, idempotency_key: str
    ) -> InsightReadState:
        return self._call(self._ops.set_read_state(lineage_id, read, if_match, idempotency_key))


class Skills(_Sync):
    def __init__(self, transport: SyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = SkillsOps(core)

    def get_draft(self, workflow_id: str) -> SkillDraft:
        return self._call(self._ops.get_draft(workflow_id))

    def list_drafts(
        self, *, known: Sequence[SkillDraftMarker] = (), cursor: str | None = None
    ) -> Page[SkillDraftSummary]:
        return self._page(self._ops.list_drafts(known), cursor)

    def get_checkpoint(
        self, workflow_id: str, *, version: int, files_digest: str
    ) -> SkillCheckpoint:
        return self._call(self._ops.get_checkpoint(workflow_id, version, files_digest))

    def list_changes(
        self, workflow_id: str, *, limit: int | None = None, cursor: str | None = None
    ) -> Page[SkillChange]:
        return self._page(self._ops.list_changes(workflow_id, limit), cursor)

    def get_change(self, workflow_id: str, change_id: str) -> SkillChangeDetail:
        return self._call(self._ops.get_change(workflow_id, change_id))

    def save(
        self,
        draft: SkillDraft,
        edits: Mapping[str, str],
        *,
        idempotency_key: str,
    ) -> SkillEditReceipt:
        """Add or update files on the reviewed snapshot. Omitted paths stay unchanged."""
        return self._call(self._ops.save(draft, edits, idempotency_key))

    def recover(
        self,
        workflow_id: str,
        change_id: str,
        *,
        action: Literal["undo", "restore"],
        expected_version: int,
        idempotency_key: str,
    ) -> SkillEditReceipt:
        return self._call(
            self._ops.recover(workflow_id, change_id, action, expected_version, idempotency_key)
        )


class Graph(_Sync):
    def __init__(self, transport: SyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = GraphOps(core)

    def list(
        self,
        *,
        revision: int | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> Page[GraphEntry]:
        return self._page(self._ops.list(revision, limit), cursor)


class Trajectories(_Sync):
    def __init__(self, transport: SyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = TrajectoriesOps(core)

    def list(
        self,
        *,
        closed: bool | None = None,
        search: str | None = None,
        workflow_id: str | None = None,
        eval_suite_id: str | None = None,
        outcome: _Outcome | None = None,
        start: str | datetime | None = None,
        end: str | datetime | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> Page[Trajectory]:
        loader = self._ops.list(
            closed=closed,
            search=search,
            workflow_id=workflow_id,
            eval_suite_id=eval_suite_id,
            outcome=outcome,
            start=start,
            end=end,
            limit=limit,
        )
        return self._page(loader, cursor)

    def get(self, trajectory_id: str) -> Trajectory:
        return self._call(self._ops.get(trajectory_id))

    def list_events(
        self,
        trajectory_id: str,
        *,
        order: Literal["asc", "desc"] | None = None,
        through: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> Page[TrajectoryEvent]:
        return self._page(self._ops.list_events(trajectory_id, order, limit, through), cursor)

    def get_atif(self, trajectory_id: str) -> TrajectoryAtif:
        return self._call(self._ops.get_atif(trajectory_id))

    def get_setup_event(self, setup_test_id: str, *, event_name: str) -> TrajectoryEvent | None:
        return self._call(self._ops.get_setup_event(setup_test_id, event_name))


class LearningSdk:
    """The Learning SDK for Python servers. With managed Intelligence, an API key is enough::

        learning = LearningSdk(api_key=os.environ["LEARNING_API_KEY"])
        token = learning.capture.create_token(user_id=user.id).token
        for workflow in learning.workflows.list():
            print(workflow.name)

    Every method raises LearningError.
    """

    def __init__(
        self,
        *,
        api_key: str | None = None,
        access_token: TokenSource | None = None,
        organization_id: str | None = None,
        project_id: str | None = None,
        api_url: str | None = None,
        ws_url: str | None = None,
        timeout: float = 15.0,
        http_client: httpx.Client | None = None,
    ) -> None:
        base, core = _configure(
            api_key, access_token, organization_id, project_id, api_url, ws_url, timeout
        )
        transport = SyncTransport(base, api_key or access_token, timeout, http_client)  # type: ignore[arg-type]
        self._transport = transport
        self.capture = Capture(transport, core)
        self.evidence = Evidence(transport, core)
        self.sources = Sources(transport, core)
        self.users = Users(transport, core)
        self.workflows = Workflows(transport, core)
        self.insights = Insights(transport, core)
        self.skills = Skills(transport, core)
        self.attempts = Attempts(transport, core)
        self.inbox = Inbox(transport, core)
        self.evals = Evals(transport, core)
        self.recordings = Recordings(transport, core)
        self.operations = Operations(transport, core)
        self.destinations = Destinations(transport, core)
        self.releases = Releases(transport, core)
        self.runtime = Runtime(transport, core)
        self.settings = Settings(transport, core)
        self.graph = Graph(transport, core)
        self.trajectories = Trajectories(transport, core)

    def close(self) -> None:
        self._transport.close()

    def __enter__(self) -> LearningSdk:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()


# ---------------------------------------------------------------------------------------------
# Async client


class AsyncCapture(_Async):
    def __init__(self, transport: AsyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = CaptureOps(core)

    async def create_token(
        self,
        *,
        user_id: str,
        user_name: str | None = None,
        setup_test_id: str | None = None,
        learning_container_ids: Sequence[str] | None = None,
        resume: str | None = None,
    ) -> CaptureToken:
        return await self._call(
            self._ops.create_token(
                user_id, user_name, setup_test_id, learning_container_ids, resume
            )
        )

    async def create_setup_outcome(
        self,
        *,
        user_id: str,
        capture_token: str,
        event_name: str,
        fields: Mapping[str, CaptureSetupField],
    ) -> CaptureSetupOutcome:
        """Register the saved outcome for this Desktop setup capture."""
        return await self._call(
            self._ops.create_setup_outcome(
                user_id=user_id,
                capture_token=capture_token,
                event_name=event_name,
                fields=fields,
            )
        )


class AsyncEvidence(_Async):
    def __init__(self, transport: AsyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = EvidenceOps(core)

    async def submit(
        self,
        *,
        source_id: str,
        batch_id: str,
        trajectory_id: str,
        user_id: str,
        format: EvidenceFormat,
        content: str,
        gaps: Sequence[str] | None = None,
    ) -> EvidenceReceipt:
        return await self._call(
            self._ops.submit(
                source_id=source_id,
                batch_id=batch_id,
                trajectory_id=trajectory_id,
                user_id=user_id,
                format=format,
                content=content,
                gaps=gaps,
            )
        )

    def list_revisions(
        self,
        *,
        trajectory_id: str | None = None,
        thread_id: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> AsyncPageRequest[EvidenceRevision]:
        return self._page(self._ops.list_revisions(trajectory_id, thread_id, limit), cursor)

    async def get_revision(
        self, revision: RevisionRef, *, include_metadata: bool = False
    ) -> EvidenceRevision:
        return await self._call(self._ops.get_revision(revision, include_metadata))

    def list_ranges(
        self,
        revision: RevisionRef,
        *,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> AsyncPageRequest[EvidenceRange]:
        return self._page(self._ops.list_ranges(revision, limit), cursor)

    def list_events(
        self,
        revision: RevisionRef,
        *,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> AsyncPageRequest[EvidenceEvent]:
        return self._page(self._ops.list_events(revision, limit), cursor)

    async def get_event(self, revision: RevisionRef, event_id: str) -> EvidenceEventDetail:
        return await self._call(self._ops.get_event(revision, event_id))


class AsyncSources(_Async):
    def __init__(self, transport: AsyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = SourcesOps(core)

    def list(
        self, *, limit: int | None = None, cursor: str | None = None
    ) -> AsyncPageRequest[Source]:
        return self._page(self._ops.list(limit), cursor)

    async def get(self, source_id: str) -> Source:
        return await self._call(self._ops.get(source_id))

    async def set_access(
        self,
        source_id: str,
        *,
        access: SourceAccess,
        authority: Literal["contributor", "operator"],
    ) -> None:
        await self._call(self._ops.set_access(source_id, access, authority))


class AsyncUsers(_Async):
    def __init__(self, transport: AsyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = UsersOps(core)

    async def erase(self, user_id: str, *, idempotency_key: str | None = None) -> None:
        await self._call(self._ops.erase(user_id, idempotency_key))


class AsyncWorkflows(_Async):
    def __init__(self, transport: AsyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = WorkflowsOps(core)

    def list(
        self,
        *,
        search: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> AsyncPageRequest[Workflow]:
        return self._page(self._ops.list(search, limit), cursor)

    async def get(self, workflow_id: str) -> Workflow:
        return await self._call(self._ops.get(workflow_id))

    async def get_acceptance(self, workflow_id: str) -> WorkflowAcceptance:
        return await self._call(self._ops.get_acceptance(workflow_id))

    async def get_graph(self, workflow_id: str) -> WorkflowGraph:
        return await self._call(self._ops.get_graph(workflow_id))

    def list_attempts(
        self,
        workflow_id: str,
        *,
        inclusion: Literal["included", "excluded"] | None = None,
        start: str | datetime | None = None,
        end: str | datetime | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> AsyncPageRequest[WorkflowAttempt]:
        return self._page(
            self._ops.list_attempts(workflow_id, inclusion, start, end, limit), cursor
        )

    def list_citations(
        self, workflow_id: str, *, limit: int | None = None, cursor: str | None = None
    ) -> AsyncPageRequest[WorkflowCitation]:
        return self._page(self._ops.list_citations(workflow_id, limit), cursor)

    async def get_metrics(
        self,
        workflow_id: str,
        *,
        start: str | datetime | None = None,
        end: str | datetime | None = None,
        bucket: Literal["day"] | None = None,
    ) -> WorkflowMetrics:
        return await self._call(self._ops.get_metrics(workflow_id, start, end, bucket))

    async def create(
        self,
        *,
        name: str,
        description: str,
        outcome: str,
        idempotency_key: str,
        origin: Literal["description", "recording"] = "description",
        conditions: Sequence[str] = (),
        human_decisions: Sequence[str] = (),
        capabilities: Sequence[WorkflowCapability] = (),
        source: RevisionRef | None = None,
        workflow_id: str | None = None,
    ) -> WorkflowReceipt:
        return await self._call(
            self._ops.create(
                name=name,
                description=description,
                outcome=outcome,
                origin=origin,
                conditions=conditions,
                human_decisions=human_decisions,
                capabilities=capabilities,
                source=source,
                workflow_id=workflow_id,
                idempotency_key=idempotency_key,
            )
        )

    async def save(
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
        expected_version: int,
        idempotency_key: str,
        source: RevisionRef | None = None,
    ) -> WorkflowReceipt:
        return await self._call(
            self._ops.save(
                workflow_id,
                name=name,
                description=description,
                outcome=outcome,
                origin=origin,
                conditions=conditions,
                human_decisions=human_decisions,
                capabilities=capabilities,
                source=source,
                expected_version=expected_version,
                idempotency_key=idempotency_key,
            )
        )

    async def withdraw(
        self, workflow_id: str, *, expected_version: int, idempotency_key: str
    ) -> None:
        await self._call(self._ops.withdraw(workflow_id, expected_version, idempotency_key))

    async def set_acceptance(
        self,
        workflow_id: str,
        *,
        acceptance: Literal["accepted", "dismissed"],
        expected_version: int,
        idempotency_key: str,
    ) -> WorkflowReceipt:
        return await self._call(
            self._ops.set_acceptance(workflow_id, acceptance, expected_version, idempotency_key)
        )

    async def merge(
        self,
        workflow_id: str,
        *,
        destination_workflow_id: str,
        expected_version: int,
        idempotency_key: str,
    ) -> WorkflowReceipt:
        return await self._call(
            self._ops.merge(workflow_id, destination_workflow_id, expected_version, idempotency_key)
        )


class AsyncAttempts(_Async):
    def __init__(self, transport: AsyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = AttemptsOps(core)

    async def get_correction(self, assessment_id: str, occurrence_id: str) -> AttemptCorrection:
        return await self._call(self._ops.get_correction(assessment_id, occurrence_id))

    async def correct(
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
    ) -> AttemptCorrectionReceipt:
        return await self._call(
            self._ops.correct(
                assessment_id,
                occurrence_id,
                completion=completion,
                correction=correction,
                included=included,
                reason=reason,
                expected_version=expected_version,
                idempotency_key=idempotency_key,
            )
        )


class AsyncInsights(_Async):
    def __init__(self, transport: AsyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = InsightsOps(core)

    def list(
        self,
        *,
        workflow_id: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> AsyncPageRequest[Insight]:
        return self._page(self._ops.list(workflow_id, limit), cursor)


class AsyncInbox(_Async):
    def __init__(self, transport: AsyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = InboxOps(core)

    def list(
        self,
        *,
        workflow_id: str | None = None,
        unassigned: bool = False,
        unread_only: bool = False,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> AsyncPageRequest[InboxInsight]:
        return self._page(self._ops.list(workflow_id, unassigned, unread_only, limit), cursor)

    async def get(self, lineage_id: str) -> InboxInsightDetail:
        return await self._call(self._ops.get(lineage_id))

    async def get_counts(
        self, *, workflow_id: str | None = None, unassigned: bool = False
    ) -> InsightInboxCounts:
        return await self._call(self._ops.get_counts(workflow_id, unassigned))

    async def get_read_state(self, lineage_id: str) -> InsightReadState:
        return await self._call(self._ops.get_read_state(lineage_id))

    async def set_read_state(
        self, lineage_id: str, *, read: bool, if_match: str, idempotency_key: str
    ) -> InsightReadState:
        return await self._call(
            self._ops.set_read_state(lineage_id, read, if_match, idempotency_key)
        )


class AsyncSkills(_Async):
    def __init__(self, transport: AsyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = SkillsOps(core)

    async def get_draft(self, workflow_id: str) -> SkillDraft:
        return await self._call(self._ops.get_draft(workflow_id))

    def list_drafts(
        self, *, known: Sequence[SkillDraftMarker] = (), cursor: str | None = None
    ) -> AsyncPageRequest[SkillDraftSummary]:
        return self._page(self._ops.list_drafts(known), cursor)

    async def get_checkpoint(
        self, workflow_id: str, *, version: int, files_digest: str
    ) -> SkillCheckpoint:
        return await self._call(self._ops.get_checkpoint(workflow_id, version, files_digest))

    def list_changes(
        self, workflow_id: str, *, limit: int | None = None, cursor: str | None = None
    ) -> AsyncPageRequest[SkillChange]:
        return self._page(self._ops.list_changes(workflow_id, limit), cursor)

    async def get_change(self, workflow_id: str, change_id: str) -> SkillChangeDetail:
        return await self._call(self._ops.get_change(workflow_id, change_id))

    async def save(
        self,
        draft: SkillDraft,
        edits: Mapping[str, str],
        *,
        idempotency_key: str,
    ) -> SkillEditReceipt:
        """Add or update files on the reviewed snapshot. Omitted paths stay unchanged."""
        return await self._call(self._ops.save(draft, edits, idempotency_key))

    async def recover(
        self,
        workflow_id: str,
        change_id: str,
        *,
        action: Literal["undo", "restore"],
        expected_version: int,
        idempotency_key: str,
    ) -> SkillEditReceipt:
        return await self._call(
            self._ops.recover(workflow_id, change_id, action, expected_version, idempotency_key)
        )


class AsyncGraph(_Async):
    def __init__(self, transport: AsyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = GraphOps(core)

    def list(
        self,
        *,
        revision: int | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> AsyncPageRequest[GraphEntry]:
        return self._page(self._ops.list(revision, limit), cursor)


class AsyncTrajectories(_Async):
    def __init__(self, transport: AsyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = TrajectoriesOps(core)

    def list(
        self,
        *,
        closed: bool | None = None,
        search: str | None = None,
        workflow_id: str | None = None,
        eval_suite_id: str | None = None,
        outcome: _Outcome | None = None,
        start: str | datetime | None = None,
        end: str | datetime | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> AsyncPageRequest[Trajectory]:
        loader = self._ops.list(
            closed=closed,
            search=search,
            workflow_id=workflow_id,
            eval_suite_id=eval_suite_id,
            outcome=outcome,
            start=start,
            end=end,
            limit=limit,
        )
        return self._page(loader, cursor)

    async def get(self, trajectory_id: str) -> Trajectory:
        return await self._call(self._ops.get(trajectory_id))

    def list_events(
        self,
        trajectory_id: str,
        *,
        order: Literal["asc", "desc"] | None = None,
        through: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> AsyncPageRequest[TrajectoryEvent]:
        return self._page(self._ops.list_events(trajectory_id, order, limit, through), cursor)

    async def get_atif(self, trajectory_id: str) -> TrajectoryAtif:
        return await self._call(self._ops.get_atif(trajectory_id))

    async def get_setup_event(
        self, setup_test_id: str, *, event_name: str
    ) -> TrajectoryEvent | None:
        return await self._call(self._ops.get_setup_event(setup_test_id, event_name))


class AsyncLearningSdk:
    """The async Learning SDK, for asyncio servers. Same groups and methods as LearningSdk."""

    def __init__(
        self,
        *,
        api_key: str | None = None,
        access_token: AsyncTokenSource | None = None,
        organization_id: str | None = None,
        project_id: str | None = None,
        api_url: str | None = None,
        ws_url: str | None = None,
        timeout: float = 15.0,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        base, core = _configure(
            api_key, access_token, organization_id, project_id, api_url, ws_url, timeout
        )
        transport = AsyncTransport(base, api_key or access_token, timeout, http_client)  # type: ignore[arg-type]
        self._transport = transport
        self.capture = AsyncCapture(transport, core)
        self.evidence = AsyncEvidence(transport, core)
        self.sources = AsyncSources(transport, core)
        self.users = AsyncUsers(transport, core)
        self.workflows = AsyncWorkflows(transport, core)
        self.insights = AsyncInsights(transport, core)
        self.skills = AsyncSkills(transport, core)
        self.attempts = AsyncAttempts(transport, core)
        self.inbox = AsyncInbox(transport, core)
        self.evals = AsyncEvals(transport, core)
        self.recordings = AsyncRecordings(transport, core)
        self.operations = AsyncOperations(transport, core)
        self.destinations = AsyncDestinations(transport, core)
        self.releases = AsyncReleases(transport, core)
        self.runtime = AsyncRuntime(transport, core)
        self.settings = AsyncSettings(transport, core)
        self.graph = AsyncGraph(transport, core)
        self.trajectories = AsyncTrajectories(transport, core)

    async def aclose(self) -> None:
        await self._transport.aclose()

    async def __aenter__(self) -> AsyncLearningSdk:
        return self

    async def __aexit__(self, *_: object) -> None:
        await self.aclose()
