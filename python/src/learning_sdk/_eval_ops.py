from __future__ import annotations

from datetime import datetime
from typing import Any

from ._eval_types import (
    EvalCase,
    EvalCoverage,
    EvalImport,
    EvalInsight,
    EvalInsightDismissal,
    EvalRevision,
    EvalRevisionReceipt,
    EvalSuite,
)
from ._http import invalid_argument, segment, text
from ._ops import (
    MIB,
    Core,
    Loader,
    Op,
    PageData,
    _invalid,
    _of,
    _parse_page,
    _time_range,
    _version,
)
from ._types import WorkflowAttempt, from_wire


class EvalsOps:
    def __init__(self, core: Core) -> None:
        self._core = core

    @staticmethod
    def _suites(root: str) -> str:
        return f"{root}/learning/eval-suites"

    @staticmethod
    def _revision(root: str, suite_id: str, revision: int) -> str:
        return f"{EvalsOps._suites(root)}/{segment(suite_id, 'suite_id')}/revisions/{revision}"

    def list_suites(self, limit: int | None) -> Loader[EvalSuite]:
        self._core.require_access_token()
        return self._core.lister(
            self._suites,
            lambda _first: {},
            lambda data: _parse_page(data, _of(EvalSuite)),
            limit,
        )

    def list_cases(
        self, suite_id: str, revision: int, case_id: str | None, limit: int | None
    ) -> Loader[EvalCase]:
        self._core.require_access_token()
        _version(revision, "revision", minimum=1)

        def parse(data: Any) -> PageData[EvalCase]:
            page = _parse_page(data, _of(EvalCase), "cases")
            page.extra["eval_revision"] = from_wire(EvalRevision, data)
            return page

        return self._core.lister(
            lambda root: self._revision(root, suite_id, revision),
            lambda _first: {"caseId": case_id},
            parse,
            limit,
            32 * MIB,
        )

    def list_coverage(
        self,
        *,
        workflow_id: str | None,
        criteria_cursor: str | None,
        start: str | datetime | None,
        end: str | datetime | None,
        limit: int | None,
    ) -> Loader[EvalCoverage]:
        self._core.require_access_token()
        if criteria_cursor is not None and workflow_id is None:
            raise invalid_argument("criteria_cursor needs workflow_id.")
        query = {
            "workflowId": workflow_id,
            "criteriaCursor": criteria_cursor,
            **_time_range(start, end),
        }

        def parse(data: Any) -> PageData[EvalCoverage]:
            page = _parse_page(data, _of(EvalCoverage))
            status = data.get("status")
            if status not in ("available", "unknown"):
                raise _invalid()
            page.extra["coverage_status"] = status
            return page

        return self._core.lister(
            lambda root: f"{root}/learning/eval-coverage",
            lambda _first: query,
            parse,
            limit,
            16 * MIB,
        )

    def list_attempts(
        self,
        suite_id: str,
        revision: int,
        *,
        workflow_id: str,
        criterion_ref: str,
        start: str | datetime | None,
        end: str | datetime | None,
        limit: int | None,
    ) -> Loader[WorkflowAttempt]:
        self._core.require_access_token()
        _version(revision, "revision", minimum=1)
        query = {
            "workflowId": text(workflow_id, "workflow_id"),
            "criterionRef": text(criterion_ref, "criterion_ref"),
            **_time_range(start, end),
        }
        return self._core.lister(
            lambda root: f"{self._revision(root, suite_id, revision)}/attempts",
            lambda _first: query,
            lambda data: _parse_page(data, _of(WorkflowAttempt)),
            limit,
            16 * MIB,
        )

    def import_revision(
        self,
        suite_id: str,
        revision: int,
        content: EvalImport,
        idempotency_key: str,
    ) -> Op[EvalRevisionReceipt]:
        self._core.require_access_token()
        return self._core.write(
            "POST",
            lambda root: f"{self._suites(root)}/{segment(suite_id, 'suite_id')}/revisions",
            {
                "revision": _version(revision, "revision", minimum=1),
                "content": dict(content),
            },
            idempotency_key=idempotency_key,
            request_limit=32 * MIB,
            parse=_of(EvalRevisionReceipt),
        )

    def get_insights(self) -> Op[list[EvalInsight]]:
        self._core.require_access_token()

        def parse(data: Any) -> list[EvalInsight]:
            items = data.get("items") if isinstance(data, dict) else None
            if not isinstance(items, list):
                raise _invalid()
            return [from_wire(EvalInsight, item) for item in items]

        return self._core.get(lambda root: f"{root}/learning/eval-insights", {}, parse)

    def set_dismissal(
        self,
        insight_id: str,
        dismissed: bool,
        expected_version: int,
        idempotency_key: str,
    ) -> Op[EvalInsightDismissal]:
        self._core.require_access_token()
        if type(expected_version) is not int or expected_version not in (0, 1):
            raise invalid_argument("expected_version must be 0 (shown) or 1 (dismissed).")
        return self._core.write(
            "PUT",
            lambda root: (
                f"{root}/learning/eval-insights/{segment(insight_id, 'insight_id')}/dismissal"
            ),
            {"dismissed": dismissed},
            idempotency_key=idempotency_key,
            expected_version=expected_version,
            parse=_of(EvalInsightDismissal),
        )
