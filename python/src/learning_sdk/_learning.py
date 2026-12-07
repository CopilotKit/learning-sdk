from __future__ import annotations

from collections.abc import Iterator
from datetime import datetime, timezone
from typing import Any, Literal, TypedDict, cast

from ._errors import LearningError
from ._http import Credential, Transport, segment
from ._page import Page, invalid_response, paginate, parse_page
from ._project import MIB, Project


class EvidenceLocator(TypedDict):
    sourceId: str
    trajectoryId: str
    revisionId: str


class Workflow(TypedDict):
    workflowId: str
    version: int
    acceptance: Literal["accepted", "suggested", "merged"]
    mergedInto: str | None
    origin: Literal["description", "recording", "discovered"]
    name: str
    description: str
    outcome: str
    conditions: list[str]
    humanDecisions: list[str]
    source: EvidenceLocator | None  # The evidence revision the Workflow was found in.


class WorkflowAcceptance(TypedDict):
    acceptance: Literal["accepted", "suggested", "merged"]
    mergedInto: str | None
    version: int


class WorkflowOccurrence(EvidenceLocator):
    workflowId: str
    matchedWorkflowId: str
    assessmentId: str
    occurrenceId: str
    graphRevision: int
    sourceEventIds: list[str]
    observedAt: str
    completion: Literal["completed", "incomplete", "unknown"]
    correction: Literal["corrected", "uncorrected", "unknown"]
    included: bool
    reviewVersion: int


class WorkflowCitation(EvidenceLocator):
    kind: Literal["representative", "contrary"]
    eventId: str
    matchedWorkflowId: str


class WorkflowEvidence(Page):
    """``items`` are the citations (``citations`` on the wire)."""

    source: EvidenceLocator | None


class Insight(EvidenceLocator):
    insightId: str
    kind: Literal["procedure", "capability", "instrumentation"]
    finding: str
    sourceEventIds: list[str]
    assessorVersion: str
    graphRevision: int


class ProjectInsight(Insight):
    """An Insight in the Project-wide list. ``workflowId`` is None for unnamed work."""

    workflowId: str | None


class WorkflowMetricBucket(TypedDict):
    """Counts for one UTC day. ``start`` is the day's first instant."""

    start: str
    total: int
    completionKnown: int
    completed: int
    completionUnknown: int
    correctionKnown: int
    corrected: int
    correctionUnknown: int


class _WorkflowTotals(TypedDict):
    total: int
    completionKnown: int
    completed: int
    completionUnknown: int
    correctionKnown: int
    corrected: int
    correctionUnknown: int
    completionRate: float | None
    correctionRate: float | None


class WorkflowMetrics(_WorkflowTotals, total=False):
    """Counts over a time window. A rate is None while ``total`` is 0. ``buckets`` is present
    with ``bucket="day"``: one entry per UTC day the window touches, empty days included."""

    buckets: list[WorkflowMetricBucket]


class SkillDraft(TypedDict):
    workflowId: str
    version: int
    files: dict[str, str]
    filesDigest: str | None  # None while the draft has no files.


class SkillCheckpoint(TypedDict):
    workflowId: str
    version: int
    files: dict[str, str]
    filesDigest: str
    reviewerId: str


class GraphEntry(EvidenceLocator, total=False):
    """One graph entry. ``kind`` is action, edge, gap, state or occurrence-correction, and
    the fields that follow depend on it. Read the fields you need with ``.get``."""

    shard: int
    sourceEventIds: list[str]
    kind: str
    assertionId: str
    writerId: str
    target: str
    supersedes: str
    citations: list[dict[str, str]]
    localEventIds: list[str]


class ProjectGraphPage(Page):
    """``items`` are the entries (``entries`` on the wire)."""

    revision: int


class _TrajectoryLearningBase(TypedDict):
    workflows: list[dict[str, str]]
    outcome: Literal["complete", "incomplete", "unknown"] | None
    correction: Literal["corrected", "uncorrected", "unknown"] | None


class TrajectoryLearning(_TrajectoryLearningBase, total=False):
    """What Learning knows about a live-captured Trajectory. Absent means unknown, not empty.
    ``evals`` is never sent to a Project key."""

    evals: list[dict[str, Any]]


class _TrajectoryBase(TypedDict):
    trajectoryId: str
    projectId: str
    endUserId: str
    endUserName: str | None
    createdAt: str
    firstEventAt: str | None
    lastEventAt: str | None
    closure: dict[str, Any] | None
    eventCount: int
    droppedCount: int
    rejectedCount: int


class TrajectorySummary(_TrajectoryBase, total=False):
    learning: TrajectoryLearning


class AtifBundle(TypedDict):
    """One run of a Trajectory as an ATIF v1.8 document, with the receipt that cites its source
    events. ``media`` is empty. The documents are plain dicts: this package has no ATIF codec."""

    trajectory: dict[str, Any]
    receipt: dict[str, Any]
    media: dict[str, Any]


class AtifExport(TypedDict):
    """A closed Trajectory as ATIF v1.8: one bundle per run."""

    bundles: list[AtifBundle]


class TrajectoryRecord(TypedDict):
    eventId: str
    trajectoryId: str
    position: str
    persistedAt: str
    event: dict[str, Any]


class TrajectoryEventsPage(Page):
    """``items`` are the records (``records`` on the wire). ``throughCursor`` pins later history
    pages to the first page's end. ``hasMore`` is true while more remain. The server keeps
    sending a cursor after the last history page. Here a history page with ``hasMore`` false has
    ``nextCursor`` None, so it ends a walk. A ``since`` page keeps its cursor, which is what a
    poll resumes from, including after an empty page."""

    throughCursor: str | None
    hasMore: bool


def _timestamp(value: str | datetime | None) -> str | None:
    if value is None:
        return None
    try:
        parsed = (
            value
            if isinstance(value, datetime)
            else datetime.fromisoformat(value.replace("Z", "+00:00"))
        )
    except (ValueError, AttributeError):
        raise LearningError("INVALID_REQUEST", status=400) from None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return (
        parsed.astimezone(timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def _object(data: object, *required: str) -> dict[str, Any]:
    if not isinstance(data, dict) or any(key not in data for key in required):
        raise invalid_response()
    return data


class LearningClient:
    """Read the Learning output for one Project: Workflows, Insights, Skills, the Project Graph
    and Trajectories.

    Every method is a GET and raises ``LearningError``. A Project key reads these for its
    own Project, as do user, CLI and federated tokens (pass a function that returns the token).
    A Project key never reads a Recording, and there are no Recording reads here
    (docs/SERVER-CONTRACT.md). Each call blocks
    for up to ``timeout`` seconds. In an async framework, call it with ``asyncio.to_thread``.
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
        self._root = self._project.root
        self._learning = f"{self._root}/learning"

    def _workflow(self, workflow_id: str) -> str:
        return f"{self._learning}/workflows/{segment(workflow_id)}"

    def _read(
        self,
        path: str,
        query: dict[str, str | int | None] | None = None,
        limit: int | None = None,
    ) -> Any:
        return self._project.read(
            path, query, **({} if limit is None else {"limit": limit})
        )

    def list_workflows(
        self, *, cursor: str | None = None, limit: int | None = None
    ) -> Page:
        """``listWorkflows``"""
        return parse_page(
            self._read(
                f"{self._learning}/workflows", {"cursor": cursor, "limit": limit}
            )
        )

    def read_workflow(self, workflow_id: str) -> Workflow:
        """``readWorkflow``"""
        return cast(
            Workflow,
            _object(
                self._read(self._workflow(workflow_id)),
                "workflowId",
                "version",
                "acceptance",
            ),
        )

    def read_workflow_acceptance(self, workflow_id: str) -> WorkflowAcceptance:
        """``readWorkflowAcceptance``"""
        return cast(
            WorkflowAcceptance,
            _object(
                self._read(f"{self._workflow(workflow_id)}/acceptance"),
                "acceptance",
                "mergedInto",
                "version",
            ),
        )

    def list_occurrences(
        self, workflow_id: str, *, cursor: str | None = None, limit: int | None = None
    ) -> Page:
        """``listOccurrences``"""
        return parse_page(
            self._read(
                f"{self._workflow(workflow_id)}/occurrences",
                {"cursor": cursor, "limit": limit},
            )
        )

    def read_workflow_evidence(
        self, workflow_id: str, *, cursor: str | None = None, limit: int | None = None
    ) -> WorkflowEvidence:
        """``readWorkflowEvidence``: the citations behind a Workflow."""
        data = self._read(
            f"{self._workflow(workflow_id)}/evidence",
            {"cursor": cursor, "limit": limit},
        )
        page = parse_page(data, "citations")
        return cast(WorkflowEvidence, {"source": data.get("source"), **page})

    def list_insights(
        self, workflow_id: str, *, cursor: str | None = None, limit: int | None = None
    ) -> Page:
        """``listInsights``: the Insights found for a Workflow."""
        return parse_page(
            self._read(
                f"{self._workflow(workflow_id)}/insights",
                {"cursor": cursor, "limit": limit},
            )
        )

    def list_project_insights(
        self,
        *,
        workflow_id: str | None = None,
        cursor: str | None = None,
        limit: int | None = None,
    ) -> Page:
        """``listProjectInsights``: every current Insight of the Project that a readable
        assessment backs, including Insights about unnamed work (``workflowId`` None), ordered by
        ``insightId``. ``workflow_id`` keeps one Workflow's Insights. A cursor is bound to the
        filter and ``limit`` it came from, so send the same ones with it. ``nextCursor`` is None
        on the last page."""
        return parse_page(
            self._read(
                f"{self._learning}/insights",
                {"workflowId": workflow_id, "cursor": cursor, "limit": limit},
            )
        )

    def iterate_project_insights(
        self, *, workflow_id: str | None = None, limit: int | None = None
    ) -> Iterator[ProjectInsight]:
        """Every current Project Insight, page by page, with the same ``workflow_id`` and
        ``limit`` on each page as the server's cursor requires. Stops at the last page."""
        return paginate(
            self.list_project_insights, workflow_id=workflow_id, limit=limit
        )

    def read_metrics(
        self,
        workflow_id: str,
        *,
        start: str | datetime | None = None,
        end: str | datetime | None = None,
        bucket: Literal["day"] | None = None,
    ) -> WorkflowMetrics:
        """``readMetrics``: counts from ``start`` (inclusive) to ``end`` (exclusive).
        ``bucket="day"`` adds per-day ``buckets`` and needs both times, at most 366 days apart."""
        return cast(
            WorkflowMetrics,
            _object(
                self._read(
                    f"{self._workflow(workflow_id)}/metrics",
                    {
                        "start": _timestamp(start),
                        "end": _timestamp(end),
                        "bucket": bucket,
                    },
                ),
                "total",
                "completionRate",
                "correctionRate",
            ),
        )

    def read_skill_draft(self, workflow_id: str) -> SkillDraft:
        """``readSkillDraft``: the current Skill files for a Workflow."""
        return cast(
            SkillDraft,
            _object(
                self._read(f"{self._workflow(workflow_id)}/skill", limit=16 * MIB),
                "workflowId",
                "version",
                "files",
                "filesDigest",
            ),
        )

    def read_skill_checkpoint(
        self, workflow_id: str, *, version: int, files_digest: str
    ) -> SkillCheckpoint:
        """``readSkillCheckpoint``: a reviewed version of the Skill files, pinned by digest."""
        if type(version) is not int or version < 0:
            raise LearningError("INVALID_REQUEST", status=400)
        return cast(
            SkillCheckpoint,
            _object(
                self._read(
                    f"{self._workflow(workflow_id)}/checkpoints/{version}",
                    {"filesDigest": files_digest},
                    16 * MIB,
                ),
                "workflowId",
                "version",
                "files",
                "filesDigest",
                "reviewerId",
            ),
        )

    def read_project_graph(
        self,
        *,
        revision: int | None = None,
        cursor: str | None = None,
        limit: int | None = None,
    ) -> ProjectGraphPage:
        """``readProjectGraph``: the graph's entries, newest revision by default. For later
        pages pass the same ``revision`` that the first page reported, with the ``cursor``."""
        data = self._read(
            f"{self._learning}/project-graph",
            {"revision": revision, "cursor": cursor, "limit": limit},
            4 * MIB,
        )
        page = parse_page(data, "entries")
        if type(data.get("revision")) is not int:
            raise invalid_response()
        return cast(ProjectGraphPage, {"revision": data["revision"], **page})

    def list_trajectories(
        self,
        *,
        closed: bool = False,
        search: str | None = None,
        workflow_id: str | None = None,
        eval_suite_id: str | None = None,
        outcome: Literal["complete", "incomplete", "unknown", "unassessed"]
        | None = None,
        start: str | datetime | None = None,
        end: str | datetime | None = None,
        cursor: str | None = None,
        limit: int | None = None,
    ) -> Page:
        """``listProjectTrajectories``. ``closed=True`` lists only sealed Trajectories.
        ``workflow_id`` and ``outcome`` need ``learning-workflows:read``, ``eval_suite_id`` needs
        ``learning-evals:read``. ``start`` and ``end`` bound the Trajectory start."""
        return parse_page(
            self._read(
                f"{self._root}/trajectories",
                {
                    "closed": "true" if closed else None,
                    "search": search,
                    "workflowId": workflow_id,
                    "evalSuiteId": eval_suite_id,
                    "outcome": outcome,
                    "start": _timestamp(start),
                    "end": _timestamp(end),
                    "cursor": cursor,
                    "limit": limit,
                },
            )
        )

    def read_trajectory(self, trajectory_id: str) -> TrajectorySummary:
        """``getProjectTrajectory``"""
        return cast(
            TrajectorySummary,
            _object(
                self._read(f"{self._root}/trajectories/{segment(trajectory_id)}"),
                "trajectoryId",
                "endUserId",
                "eventCount",
            ),
        )

    def read_trajectory_atif(self, trajectory_id: str) -> AtifExport:
        """``getProjectTrajectory`` with ``format=atif``: the closed, sealed Trajectory as ATIF
        v1.8, one bundle per run.

        An open Trajectory (or one whose seal is not yet stored) raises ``TRAJECTORY_NOT_SEALED``
        (409, retryable): wait for the capture to finish and try again. An export over 32 runs or
        8 MiB raises ``TRAJECTORY_ATIF_TOO_LARGE`` (413): read the events instead.
        """
        data = self._read(
            f"{self._root}/trajectories/{segment(trajectory_id)}",
            {"format": "atif"},
            9 * MIB,
        )
        bundles = data.get("bundles") if isinstance(data, dict) else None
        if not isinstance(bundles, list) or len(bundles) > 32:
            raise invalid_response()
        for bundle in bundles:
            trajectory = bundle.get("trajectory") if isinstance(bundle, dict) else None
            if not (
                isinstance(trajectory, dict)
                and trajectory.get("schema_version") == "ATIF-v1.8"
                and isinstance(trajectory.get("steps"), list)
                and isinstance(bundle.get("receipt"), dict)
                and isinstance(bundle.get("media"), dict)
            ):
                raise invalid_response()
        return cast(AtifExport, {"bundles": bundles})

    def list_trajectory_events(
        self,
        trajectory_id: str,
        *,
        mode: Literal["history", "since"] | None = None,
        order: Literal["asc", "desc"] | None = None,
        through: str | None = None,
        cursor: str | None = None,
        limit: int | None = None,
    ) -> TrajectoryEventsPage:
        """``listTrajectoryEvents``. History mode reads from the start, or newest first with
        ``order="desc"``. Pass the first page's ``throughCursor`` as ``through`` on later
        history pages."""
        data = self._read(
            f"{self._root}/trajectories/{segment(trajectory_id)}/events",
            {
                "mode": mode,
                "order": order,
                "through": through,
                "cursor": cursor,
                "limit": limit,
            },
            16 * MIB,
        )
        page = parse_page(data, "records")
        through_cursor = data.get("throughCursor")
        if not (
            through_cursor is None or isinstance(through_cursor, str)
        ) or not isinstance(data.get("hasMore"), bool):
            raise invalid_response()
        ended = mode != "since" and not data["hasMore"]
        return cast(
            TrajectoryEventsPage,
            {
                **page,
                "nextCursor": None if ended else page["nextCursor"],
                "throughCursor": through_cursor,
                "hasMore": data["hasMore"],
            },
        )

    def iterate_trajectory_events(
        self,
        trajectory_id: str,
        *,
        order: Literal["asc", "desc"] | None = None,
        limit: int | None = None,
    ) -> Iterator[TrajectoryRecord]:
        """Every event of a Trajectory in history order. The walk pins ``through`` to the first
        page's end, so events that arrive later do not move it. Pass ``order="desc"`` for newest
        first."""
        through: str | None = None
        cursor: str | None = None
        while True:
            page = self.list_trajectory_events(
                trajectory_id,
                mode="history",
                order=order,
                through=through,
                cursor=cursor,
                limit=limit,
            )
            yield from page["items"]
            through = through or page["throughCursor"]
            cursor = page["nextCursor"]
            if cursor is None:
                return
