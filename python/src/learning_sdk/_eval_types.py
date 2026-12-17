from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal, TypedDict

from ._types import RevisionRef


class _EvalImportMappingRequired(TypedDict):
    caseId: str
    criterionId: str
    workflowId: str
    target: str


class EvalImportAttemptRef(TypedDict):
    assessmentId: str
    occurrenceId: str


class _OutcomeMapping(_EvalImportMappingRequired):
    path: Literal["outcome"]


class _RecoveryMapping(_EvalImportMappingRequired):
    path: Literal["recovery"]


class _RecoveryWithAttempt(_RecoveryMapping, total=False):
    occurrence: EvalImportAttemptRef


EvalImportMapping = _OutcomeMapping | _RecoveryWithAttempt


class _EvalFileImportRequired(TypedDict):
    filename: str
    content: str


class EvalFileImport(_EvalFileImportRequired, total=False):
    mappings: list[EvalImportMapping]


class _ReviewAttribution(TypedDict, total=False):
    reviewer: str | None
    reviewedAt: str | None
    note: str


class _LabelCorrection(_ReviewAttribution):
    verdict: Literal["label-wrong"]
    expected: Any


class _Review(_ReviewAttribution):
    verdict: Literal["confirmed", "scorer-wrong"]


EvalImportReview = _LabelCorrection | _Review


class _AttemptIdentity(TypedDict):
    id: str


class EvalImportAttempt(_AttemptIdentity, total=False):
    output: Any
    error: str | None
    toolErrors: list[dict[str, Any]]
    scores: list[dict[str, Any]]
    reviews: list[EvalImportReview]
    provenance: dict[str, Any]


class _EvalImportCaseRequired(TypedDict):
    id: str
    input: Any


class EvalImportCase(_EvalImportCaseRequired, total=False):
    name: str
    expected: Any
    metadata: dict[str, Any]
    split: Literal["teach", "heldout", "unknown"]
    criteria: list[dict[str, Any]]
    attempts: list[EvalImportAttempt]


class _EvalStructuredImportRequired(TypedDict):
    name: str
    cases: list[EvalImportCase]


class EvalStructuredImport(_EvalStructuredImportRequired, total=False):
    mappings: list[EvalImportMapping]
    provenance: dict[str, Any]


EvalImport = EvalFileImport | EvalStructuredImport


@dataclass(frozen=True)
class EvalRevisionReceipt:
    suite_id: str
    revision: int
    name: str
    case_count: int


@dataclass(frozen=True)
class EvalRevision(EvalRevisionReceipt):
    provenance: dict[str, Any]


@dataclass(frozen=True)
class EvalObservations:
    attempts: int
    completed: int
    completion_known: int
    corrected: int
    correction_known: int


@dataclass(frozen=True)
class EvalWorkflow:
    id: str
    name: str


@dataclass(frozen=True)
class EvalSuite(EvalRevisionReceipt):
    format: str | None
    workflow_count: int
    workflows: list[EvalWorkflow]
    observations: EvalObservations | None = None


@dataclass(frozen=True)
class EvalEvaluator:
    name: str
    version: str | None = None


@dataclass(frozen=True)
class EvalCriterion:
    id: str
    definition: Any
    evaluator: EvalEvaluator | None = None


@dataclass(frozen=True)
class EvalScore:
    criterion_id: str
    value: float | None
    verdict: Literal["pass", "fail", "unassessed"] | None = None
    comment: str | None = None


@dataclass(frozen=True)
class EvalReview:
    verdict: Literal["confirmed", "label-wrong", "scorer-wrong"]
    reviewer: str | None = None
    reviewed_at: str | None = None
    expected: Any = None
    note: str | None = None


@dataclass(frozen=True)
class EvalToolError:
    tool: str
    error: str
    count: int


@dataclass(frozen=True)
class EvalCaseAttempt:
    id: str
    output: Any = None
    error: str | None = None
    tool_errors: list[EvalToolError] = field(default_factory=list)
    scores: list[EvalScore] = field(default_factory=list)
    reviews: list[EvalReview] = field(default_factory=list)
    provenance: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class EvalAttemptRef:
    assessment_id: str
    occurrence_id: str


@dataclass(frozen=True)
class EvalMapping:
    criterion_id: str
    workflow_id: str
    path: Literal["outcome", "recovery"]
    target: str
    occurrence: EvalAttemptRef | None


@dataclass(frozen=True)
class EvalCase:
    id: str
    input: Any
    metadata: dict[str, Any]
    split: Literal["teach", "heldout", "unknown"]
    criteria: list[EvalCriterion]
    attempts: list[EvalCaseAttempt]
    mappings: list[EvalMapping]
    name: str | None = None
    expected: Any = None


@dataclass(frozen=True)
class EvalCoverageCriterion:
    suite_id: str
    revision: int
    case_id: str
    criterion_id: str
    criterion_ref: str
    path: Literal["outcome", "recovery"]
    target: str
    observations: EvalObservations | None = None


@dataclass(frozen=True)
class EvalCoverageAttempt(RevisionRef):
    assessment_id: str
    occurrence_id: str
    source_event_ids: list[str]


@dataclass(frozen=True)
class EvalCoverageSuggestion:
    kind: Literal["create-eval", "add-recovery-case", "add-missing-criterion"]
    occurrences: list[EvalCoverageAttempt]
    missing: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class EvalCoverage:
    workflow_id: str
    name: str
    acceptance: Literal["accepted", "suggested"]
    coverage: Literal["unknown", "covered", "partial", "uncovered"]
    criteria: list[EvalCoverageCriterion]
    suggestions: list[EvalCoverageSuggestion]
    criteria_next_cursor: str | None = None


@dataclass(frozen=True)
class EvalInsight:
    insight_id: str
    workflow_id: str
    workflow_name: str
    eval_name: str
    kind: Literal["coverage-gap", "missing-demonstration"]
    title: str
    description: str
    dismissed: bool


@dataclass(frozen=True)
class EvalInsightDismissal:
    insight_id: str
    dismissed: bool
