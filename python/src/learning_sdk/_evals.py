from __future__ import annotations

from datetime import datetime

from ._eval_ops import EvalsOps
from ._eval_types import (
    EvalCase,
    EvalCoverage,
    EvalImport,
    EvalInsight,
    EvalInsightDismissal,
    EvalRevisionReceipt,
    EvalSuite,
)
from ._http import AsyncTransport, SyncTransport
from ._ops import Core
from ._resources import AsyncPageRequest, Page, _Async, _Sync
from ._types import WorkflowAttempt


class Evals(_Sync):
    def __init__(self, transport: SyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = EvalsOps(core)

    def list_suites(
        self, *, limit: int | None = None, cursor: str | None = None
    ) -> Page[EvalSuite]:
        return self._page(self._ops.list_suites(limit), cursor)

    def list_cases(
        self,
        suite_id: str,
        revision: int,
        *,
        case_id: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> Page[EvalCase]:
        return self._page(self._ops.list_cases(suite_id, revision, case_id, limit), cursor)

    def list_coverage(
        self,
        *,
        workflow_id: str | None = None,
        criteria_cursor: str | None = None,
        start: str | datetime | None = None,
        end: str | datetime | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> Page[EvalCoverage]:
        return self._page(
            self._ops.list_coverage(
                workflow_id=workflow_id,
                criteria_cursor=criteria_cursor,
                start=start,
                end=end,
                limit=limit,
            ),
            cursor,
        )

    def list_attempts(
        self,
        suite_id: str,
        revision: int,
        *,
        workflow_id: str,
        criterion_ref: str,
        start: str | datetime | None = None,
        end: str | datetime | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> Page[WorkflowAttempt]:
        return self._page(
            self._ops.list_attempts(
                suite_id,
                revision,
                workflow_id=workflow_id,
                criterion_ref=criterion_ref,
                start=start,
                end=end,
                limit=limit,
            ),
            cursor,
        )

    def import_revision(
        self,
        suite_id: str,
        revision: int,
        *,
        content: EvalImport,
        idempotency_key: str,
    ) -> EvalRevisionReceipt:
        return self._call(self._ops.import_revision(suite_id, revision, content, idempotency_key))

    def get_insights(self) -> list[EvalInsight]:
        return self._call(self._ops.get_insights())

    def set_dismissal(
        self,
        insight_id: str,
        *,
        dismissed: bool,
        expected_version: int,
        idempotency_key: str,
    ) -> EvalInsightDismissal:
        return self._call(
            self._ops.set_dismissal(insight_id, dismissed, expected_version, idempotency_key)
        )


class AsyncEvals(_Async):
    def __init__(self, transport: AsyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = EvalsOps(core)

    def list_suites(
        self, *, limit: int | None = None, cursor: str | None = None
    ) -> AsyncPageRequest[EvalSuite]:
        return self._page(self._ops.list_suites(limit), cursor)

    def list_cases(
        self,
        suite_id: str,
        revision: int,
        *,
        case_id: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> AsyncPageRequest[EvalCase]:
        return self._page(self._ops.list_cases(suite_id, revision, case_id, limit), cursor)

    def list_coverage(
        self,
        *,
        workflow_id: str | None = None,
        criteria_cursor: str | None = None,
        start: str | datetime | None = None,
        end: str | datetime | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> AsyncPageRequest[EvalCoverage]:
        return self._page(
            self._ops.list_coverage(
                workflow_id=workflow_id,
                criteria_cursor=criteria_cursor,
                start=start,
                end=end,
                limit=limit,
            ),
            cursor,
        )

    def list_attempts(
        self,
        suite_id: str,
        revision: int,
        *,
        workflow_id: str,
        criterion_ref: str,
        start: str | datetime | None = None,
        end: str | datetime | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> AsyncPageRequest[WorkflowAttempt]:
        return self._page(
            self._ops.list_attempts(
                suite_id,
                revision,
                workflow_id=workflow_id,
                criterion_ref=criterion_ref,
                start=start,
                end=end,
                limit=limit,
            ),
            cursor,
        )

    async def import_revision(
        self,
        suite_id: str,
        revision: int,
        *,
        content: EvalImport,
        idempotency_key: str,
    ) -> EvalRevisionReceipt:
        return await self._call(
            self._ops.import_revision(suite_id, revision, content, idempotency_key)
        )

    async def get_insights(self) -> list[EvalInsight]:
        return await self._call(self._ops.get_insights())

    async def set_dismissal(
        self,
        insight_id: str,
        *,
        dismissed: bool,
        expected_version: int,
        idempotency_key: str,
    ) -> EvalInsightDismissal:
        return await self._call(
            self._ops.set_dismissal(insight_id, dismissed, expected_version, idempotency_key)
        )
