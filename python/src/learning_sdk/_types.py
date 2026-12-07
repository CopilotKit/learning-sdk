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


@dataclass(frozen=True)
class EvidenceRange(EvidenceRevision):
    sequence: int = 0


@dataclass(frozen=True)
class EvidenceEvent:
    id: str
    event: dict[str, Any]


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
class Workflow:
    workflow_id: str
    version: int
    acceptance: Literal["accepted", "suggested", "merged"]
    merged_into: str | None = None
    origin: Literal["description", "recording", "discovered"] | None = None
    name: str = ""
    description: str = ""
    outcome: str = ""
    conditions: list[str] = field(default_factory=list)
    human_decisions: list[str] = field(default_factory=list)
    source: RevisionRef | None = None
    """The evidence revision the Workflow was found in."""


@dataclass(frozen=True)
class WorkflowOccurrence:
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
    completion: Literal["completed", "incomplete", "unknown"] = "unknown"
    correction: Literal["corrected", "uncorrected", "unknown"] = "unknown"
    included: bool = False
    review_version: int = 0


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
    kind: Literal["procedure", "capability", "instrumentation"] | None = None
    source_event_ids: list[str] = field(default_factory=list)
    assessor_version: str = ""
    graph_revision: int = 0
    source_id: str = ""
    trajectory_id: str = ""
    revision_id: str = ""


@dataclass(frozen=True)
class Skill:
    workflow_id: str
    version: int
    files: dict[str, str]
    """File path to content."""
    files_digest: str | None


@dataclass(frozen=True)
class SkillCheckpoint:
    workflow_id: str
    version: int
    files: dict[str, str]
    files_digest: str
    reviewer_id: str
    """The Intelligence account that reviewed this version."""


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
    citations: list[dict[str, Any]] | None = None
    local_event_ids: list[str] | None = None
    action_id: str | None = None
    action: str | None = None
    outcome: str | None = None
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
    completion: str | None = None
    correction: str | None = None


# ---------------------------------------------------------------------------------------------
# Trajectories


@dataclass(frozen=True)
class TrajectoryClosure:
    closed_at: str
    reason: Literal["explicit_finish", "reconnect_timeout"]
    linked_evidence_available: bool = False


@dataclass(frozen=True)
class Trajectory:
    _wire_names: ClassVar[dict[str, str]] = {"user_id": "endUserId", "user_name": "endUserName"}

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
    learning: dict[str, Any] | None = None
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
