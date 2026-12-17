"""Response objects: frozen dataclasses with snake_case fields, read from the camelCase wire."""

from __future__ import annotations

import dataclasses
import types
import typing
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, ClassVar, Literal, TypeVar, Union

from ._errors import LearningError

T = TypeVar("T")

EvidenceFormat = Literal["ag-ui", "atif", "claude-code", "codex", "otlp"]
SourceAccess = Literal["granted", "revoked"]
WorkflowOrigin = Literal["description", "recording", "discovered"]
WorkflowAcceptanceStatus = Literal["accepted", "suggested", "merged"]
Completion = Literal["completed", "incomplete", "unknown"]
Correction = Literal["corrected", "uncorrected", "unknown"]
CaptureSetupField = str | int | float | bool | None
InsightKind = Literal["procedure", "capability", "instrumentation"]


def _camel(name: str) -> str:
    head, *rest = name.split("_")
    return head + "".join(part[:1].upper() + part[1:] for part in rest)


def _invalid() -> LearningError:
    return LearningError("INVALID_RESPONSE")


_hints: dict[type, dict[str, Any]] = {}


def _convert(kind: Any, value: Any) -> Any:
    origin = typing.get_origin(kind)
    if origin is Union or origin is types.UnionType:
        options = [arg for arg in typing.get_args(kind) if arg is not type(None)]
        if value is None:
            return None
        return _convert(options[0], value) if len(options) == 1 else value
    if origin is list:
        (item,) = typing.get_args(kind)
        if not isinstance(value, list):
            raise _invalid()
        return [_convert(item, element) for element in value]
    if dataclasses.is_dataclass(kind) and isinstance(kind, type):
        return from_wire(kind, value)
    return value


def from_wire(cls: type[T], data: Any) -> T:
    """Builds ``cls`` from a wire object. A missing field without a default is INVALID_RESPONSE."""
    if not isinstance(data, dict):
        raise _invalid()
    hints = _hints.get(cls)
    if hints is None:
        hints = typing.get_type_hints(cls)
        _hints[cls] = hints
    names: dict[str, str] = getattr(cls, "_wire_names", {})
    values: dict[str, Any] = {}
    for item in dataclasses.fields(cls):  # type: ignore[arg-type]
        wire = names.get(item.name, _camel(item.name))
        if wire in data:
            values[item.name] = _convert(hints[item.name], data[wire])
        elif item.default is dataclasses.MISSING and item.default_factory is dataclasses.MISSING:
            raise _invalid()
    return cls(**values)


# ---------------------------------------------------------------------------------------------
# Capture


@dataclass(frozen=True)
class CaptureToken:
    token: str
    """Pass this to ``createCapture`` in the browser."""
    trajectory_id: str
    expires_at: datetime
    """The browser must connect before this time. Later reconnects call your token function."""


@dataclass(frozen=True)
class CaptureSetupOutcome:
    event_name: str
    value: dict[str, CaptureSetupField]
    """Pass the event name and value to the browser's capture.log()."""


# ---------------------------------------------------------------------------------------------
# Evidence and sources


@dataclass(frozen=True)
class RevisionRef:
    source_id: str
    trajectory_id: str
    revision_id: str


@dataclass(frozen=True)
class EvidenceReceipt(RevisionRef):
    batch_id: str
    event_count: int
    """All events through this revision, across every accepted file."""
    sha256: str


@dataclass(frozen=True)
class EvidenceRevision(RevisionRef):
    batch_id: str = ""
    event_count: int = 0
    sha256: str = ""
    range_start: int = 0
    cutoff: str = ""
    gaps: list[str] = field(default_factory=list)
    format: str = ""
    converter_version: str = ""
    metadata: EvidenceMetadata | None = None


@dataclass(frozen=True)
class EvidenceRange(EvidenceRevision):
    sequence: int = 0


@dataclass(frozen=True)
class EvidenceEvent:
    id: str
    event: dict[str, Any]


@dataclass(frozen=True)
class EvidenceEventDetail(EvidenceEvent):
    offset: int


@dataclass(frozen=True)
class EvidenceAgent:
    name: str
    version: str
    extra: dict[str, Any] | None


@dataclass(frozen=True)
class EvidenceMetadata:
    agent: EvidenceAgent


@dataclass(frozen=True)
class SourceActions:
    withdraw_consent: bool = False
    grant_consent: bool = False
    disable_operator: bool = False
    enable_operator: bool = False


@dataclass(frozen=True)
class Source:
    source_id: str
    access: SourceAccess = "revoked"
    last_sealed_at: str | None = None
    last_staged_at: str | None = None
    pending_batches: int = 0
    known_gaps: int = 0
    ownership: Literal["self", "project"] = "project"
    contributor_access: SourceAccess = "revoked"
    operator_access: SourceAccess = "revoked"
    can_manage: bool = False
    actions: SourceActions = field(default_factory=SourceActions)


# ---------------------------------------------------------------------------------------------
# Learning output


@dataclass(frozen=True)
class WorkflowCapability:
    name: str
    guidance: str | None = None
    capability_ref: str | None = None
    """Echo this reference when editing an existing capability."""


@dataclass(frozen=True)
class WorkflowAcceptance:
    acceptance: WorkflowAcceptanceStatus
    merged_into: str | None
    version: int


@dataclass(frozen=True)
class WorkflowReceipt:
    workflow_id: str
    version: int


@dataclass(frozen=True)
class Workflow:
    workflow_id: str
    version: int
    acceptance: WorkflowAcceptanceStatus
    merged_into: str | None = None
    origin: WorkflowOrigin | None = None
    name: str = ""
    description: str = ""
    outcome: str = ""
    conditions: list[str] = field(default_factory=list)
    human_decisions: list[str] = field(default_factory=list)
    source: RevisionRef | None = None
    """The evidence revision the Workflow was found in."""
    capabilities: list[WorkflowCapability] = field(default_factory=list)
    skill_generation: Literal["pending", "running", "failed"] | None = None


@dataclass(frozen=True)
class AttemptReasons:
    match: str | None = None
    completion: str | None = None
    correction: str | None = None


@dataclass(frozen=True)
class WorkflowAttempt:
    occurrence_id: str
    workflow_id: str
    source_id: str = ""
    trajectory_id: str = ""
    revision_id: str = ""
    matched_workflow_id: str = ""
    assessment_id: str = ""
    graph_revision: int = 0
    source_event_ids: list[str] = field(default_factory=list)
    observed_at: str = ""
    completion: Completion = "unknown"
    correction: Correction = "unknown"
    included: bool = False
    review_version: int = 0
    goal_anchor: str | None = None
    goal_label: str | None = None
    definition_version: int | None = None
    assessor_version: str | None = None
    reasons: AttemptReasons = field(default_factory=AttemptReasons)


@dataclass(frozen=True)
class AttemptCorrection:
    version: int
    included: bool
    correction: Correction
    completion: Completion
    reason: str | None
    reviewer_id: str | None
    reviewed_at: str | None


@dataclass(frozen=True)
class AttemptCorrectionReceipt:
    assessment_id: str
    occurrence_id: str
    version: int
    graph_revision: int


@dataclass(frozen=True)
class WorkflowCitation:
    event_id: str
    source_id: str = ""
    trajectory_id: str = ""
    revision_id: str = ""
    kind: Literal["representative", "contrary"] = "representative"
    matched_workflow_id: str = ""


@dataclass(frozen=True)
class MetricBucket:
    start: str
    total: int = 0
    completion_known: int = 0
    completed: int = 0
    completion_unknown: int = 0
    correction_known: int = 0
    corrected: int = 0
    correction_unknown: int = 0


@dataclass(frozen=True)
class WorkflowMetrics:
    total: int
    completion_rate: float | None
    correction_rate: float | None
    completion_known: int = 0
    completed: int = 0
    completion_unknown: int = 0
    correction_known: int = 0
    corrected: int = 0
    correction_unknown: int = 0
    buckets: list[MetricBucket] | None = None
    """Present with ``bucket="day"``."""


@dataclass(frozen=True)
class Insight:
    insight_id: str
    finding: str
    workflow_id: str | None = None
    """None for an Insight about work no Workflow names yet."""
    kind: InsightKind | None = None
    source_event_ids: list[str] = field(default_factory=list)
    assessor_version: str = ""
    graph_revision: int = 0
    source_id: str = ""
    trajectory_id: str = ""
    revision_id: str = ""
    title: str | None = None
    workflow_ids: list[str] = field(default_factory=list)
    statement: str | None = None
    impact: str | None = None


@dataclass(frozen=True)
class SkillDraft:
    workflow_id: str
    version: int
    files: dict[str, str]
    """File path to content."""
    files_digest: str | None


@dataclass(frozen=True)
class SkillDraftMarker:
    workflow_id: str
    version: int
    durable_seq: int


@dataclass(frozen=True)
class SkillDraftSummary(SkillDraftMarker):
    files: dict[str, str] | None
    """None when the supplied marker already matches this draft."""


@dataclass(frozen=True)
class SkillCheckpoint:
    workflow_id: str
    version: int
    files: dict[str, str]
    files_digest: str
    reviewer_id: str
    """The Intelligence account that reviewed this version."""


@dataclass(frozen=True)
class SkillEditReceipt:
    workflow_id: str
    version: int
    files_digest: str | None


@dataclass(frozen=True)
class SkillChange:
    change_id: str
    actor_id: str
    actor_name: str | None
    base_version: int
    result_version: int
    base_seq: int
    result_seq: int
    kind: Literal["human", "workflow", "recording", "trajectory", "withdrawal", "undo", "restore"]
    cause_id: str
    reason: str
    reverts_id: str | None
    created_at: str
    affects_authored_content: bool


@dataclass(frozen=True)
class SkillEvidenceSpan:
    start_ms: int
    end_ms: int


@dataclass(frozen=True)
class SkillChangeEvidence:
    workflow_id: str | None = None
    cause_id: str | None = None
    recording_id: str | None = None
    revision_id: str | None = None
    insight_id: str | None = None
    lineage_id: str | None = None
    event_ids: list[str] = field(default_factory=list)
    spans: list[SkillEvidenceSpan] = field(default_factory=list)


@dataclass(frozen=True)
class SkillChangeDetail(SkillChange):
    before: dict[str, str]
    after: dict[str, str]
    evidence: list[SkillChangeEvidence]


@dataclass(frozen=True)
class WorkflowLink:
    workflow_id: str
    name: str


@dataclass(frozen=True)
class WorkflowGraphCitation(RevisionRef):
    kind: Literal["recording", "trajectory"]
    workflow_id: str
    event_ids: list[str]


@dataclass(frozen=True)
class WorkflowActivity:
    key: str
    title: str
    kind: Literal["state", "action", "handoff", "goal"]
    shared_with: list[WorkflowLink]
    citations: list[WorkflowGraphCitation]


@dataclass(frozen=True)
class WorkflowTransition:
    _wire_names: ClassVar[dict[str, str]] = {"from_key": "from", "to_key": "to"}

    from_key: str
    to_key: str


@dataclass(frozen=True)
class WorkflowEvidenceSpan(SkillEvidenceSpan):
    event_id: str


@dataclass(frozen=True)
class WorkflowTeachingEvidence:
    kind: Literal["recording", "human"]
    workflow_id: str
    source_id: str | None = None
    trajectory_id: str | None = None
    revision_id: str | None = None
    event_ids: list[str] = field(default_factory=list)
    spans: list[WorkflowEvidenceSpan] = field(default_factory=list)
    actor_id: str | None = None
    cause_id: str | None = None


@dataclass(frozen=True)
class WorkflowTeaching:
    id: str
    statement: str
    intent: Literal[
        "guidance",
        "exception",
        "warning",
        "prohibition",
        "historical",
        "hypothetical",
        "uncertain",
    ]
    condition: str | None
    operation_key: str | None
    transferred: bool
    evidence: WorkflowTeachingEvidence


@dataclass(frozen=True)
class WorkflowGraph:
    workflow_id: str
    graph_version: int
    activities: list[WorkflowActivity]
    transitions: list[WorkflowTransition]
    teaching: list[WorkflowTeaching]
    uncertainties: list[str]


@dataclass(frozen=True)
class InboxInsight:
    lineage_id: str
    insight_id: str
    content_version: str
    first_published_at: str
    workflow_id: str | None
    workflow_name: str | None
    kind: InsightKind
    excerpt: str
    citation_count: int
    read: bool
    title: str | None = field(default=None, kw_only=True)
    workflow_ids: list[str] = field(default_factory=list, kw_only=True)


@dataclass(frozen=True)
class InboxInsightDetail(InboxInsight):
    finding: str
    source_event_ids: list[str]
    assessor_version: str
    graph_revision: int
    source_id: str
    trajectory_id: str
    revision_id: str
    statement: str | None
    impact: str | None
    read_at: str | None
    etag: str


@dataclass(frozen=True)
class InsightReadState:
    lineage_id: str
    content_version: str
    read: bool
    read_at: str | None
    etag: str


@dataclass(frozen=True)
class InsightInboxCounts:
    project_unread: int | None
    filtered_unread: int | None
    filtered_total: int | None


@dataclass(frozen=True)
class GraphEntry:
    """One Project Graph entry. Fields for other kinds are None."""

    kind: Literal["action", "edge", "gap", "state", "occurrence-correction"]
    shard: int = 0
    source_event_ids: list[str] = field(default_factory=list)
    source_id: str = ""
    trajectory_id: str = ""
    revision_id: str = ""
    assertion_id: str | None = None
    writer_id: str | None = None
    target: str | None = None
    supersedes: str | None = None
    citations: list[GraphCitation] | None = None
    local_event_ids: list[str] | None = None
    action_id: str | None = None
    action: str | None = None
    outcome: Literal["confirmed", "failed", "unknown"] | None = None
    result: str | None = None
    from_event_id: str | None = None
    to_event_id: str | None = None
    relation: str | None = None
    reason: str | None = None
    state_key: str | None = None
    title: str | None = None
    description: str | None = None
    occurrence_id: str | None = None
    assessment_id: str | None = None
    included: bool | None = None
    completion: Completion | None = None
    correction: Correction | None = None


@dataclass(frozen=True)
class GraphCitation(RevisionRef):
    event_id: str


# ---------------------------------------------------------------------------------------------
# Trajectories


@dataclass(frozen=True)
class TrajectoryClosure:
    closed_at: str
    reason: Literal["explicit_finish", "reconnect_timeout"]
    linked_evidence_available: bool = False


@dataclass(frozen=True)
class TrajectoryEval:
    suite_id: str
    name: str
    revision: int
    case_count: int
    case_ids: list[str]


@dataclass(frozen=True)
class TrajectoryLearning:
    workflows: list[WorkflowLink]
    outcome: Literal["complete", "incomplete", "unknown"] | None
    correction: Correction | None
    evals: list[TrajectoryEval] | None = None


@dataclass(frozen=True)
class Trajectory:
    _wire_names: ClassVar[dict[str, str]] = {
        "user_id": "endUserId",
        "user_name": "endUserName",
    }

    trajectory_id: str
    user_id: str
    """Your app's user ID."""
    event_count: int
    project_id: str = ""
    user_name: str | None = None
    created_at: str = ""
    first_event_at: str | None = None
    last_event_at: str | None = None
    closure: TrajectoryClosure | None = None
    dropped_count: int = 0
    rejected_count: int = 0
    learning: TrajectoryLearning | None = None
    """What Learning knows about the Trajectory. None means unknown, not empty."""


@dataclass(frozen=True)
class TrajectoryEvent:
    event_id: str
    trajectory_id: str = ""
    position: str = ""
    persisted_at: str = ""
    event: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class TrajectoryAtif:
    bundles: list[dict[str, Any]]
    """One ATIF v1.8 bundle per agent run, as plain dicts."""
