from __future__ import annotations

import re
import warnings
from collections.abc import AsyncIterator, Generator, Iterator, Sequence
from datetime import datetime
from typing import Any, Callable, Generic, Literal, TypeVar

import httpx

from ._errors import LearningError
from ._http import AsyncTokenSource, AsyncTransport, SyncTransport, TokenSource, endpoint
from ._ops import (
    MANAGED_API_URL,
    MANAGED_WS_URL,
    CaptureOps,
    Core,
    EvidenceOps,
    GraphOps,
    InsightsOps,
    Loader,
    Op,
    PageData,
    SkillsOps,
    SourcesOps,
    TrajectoriesOps,
    UsersOps,
    WorkflowsOps,
)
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
)

T = TypeVar("T")
_Outcome = Literal["complete", "incomplete", "unknown", "unassessed"]


def _run(transport: SyncTransport, op: Op[T]) -> T:
    try:
        request = next(op)
        while True:
            request = op.send(transport.send(request))
    except StopIteration as done:
        return done.value  # type: ignore[no-any-return]
    finally:
        op.close()


async def _arun(transport: AsyncTransport, op: Op[T]) -> T:
    try:
        request = next(op)
        while True:
            request = op.send(await transport.send(request))
    except StopIteration as done:
        return done.value  # type: ignore[no-any-return]
    finally:
        op.close()


def _repeat() -> LearningError:
    return LearningError("INVALID_RESPONSE", detail="A page cursor repeated.")


class Page(Generic[T]):
    """One page of a list. Iterating it yields every item on this page and every later one.

    ``revision`` is set on Project Graph pages, and ``source`` on Workflow citation pages.
    """

    def __init__(
        self, data: PageData[T], load: Loader[T], run: Callable[[Op[PageData[T]]], PageData[T]]
    ) -> None:
        self.items: list[T] = data.items
        self.next_cursor: str | None = data.next_cursor
        self.revision: int | None = data.extra.get("revision")
        self.source: RevisionRef | None = data.extra.get("source")
        self._data = data
        self._load = load
        self._run = run

    def __iter__(self) -> Iterator[T]:
        yield from self.items
        seen: set[str] = set()
        cursor = self.next_cursor
        while cursor is not None:
            if cursor in seen:
                raise _repeat()
            seen.add(cursor)
            page = self._run(self._load(cursor, self._data))
            yield from page.items
            cursor = page.next_cursor

    def __repr__(self) -> str:
        return f"Page(items={self.items!r}, next_cursor={self.next_cursor!r})"


class AsyncPage(Generic[T]):
    """One page of a list, from the async client. ``async for`` walks every later page too."""

    def __init__(self, data: PageData[T], request: AsyncPageRequest[T]) -> None:
        self.items: list[T] = data.items
        self.next_cursor: str | None = data.next_cursor
        self.revision: int | None = data.extra.get("revision")
        self.source: RevisionRef | None = data.extra.get("source")
        self._data = data
        self._request = request

    def __aiter__(self) -> AsyncIterator[T]:
        return self._request._walk(self._data)


class AsyncPageRequest(Generic[T]):
    """Await it for one page, or ``async for`` it for every item on every page."""

    def __init__(self, transport: AsyncTransport, load: Loader[T], cursor: str | None) -> None:
        self._transport = transport
        self._load = load
        self._cursor = cursor

    async def _first(self) -> AsyncPage[T]:
        return AsyncPage(await _arun(self._transport, self._load(self._cursor, None)), self)

    def __await__(self) -> Generator[Any, None, AsyncPage[T]]:
        return self._first().__await__()

    def __aiter__(self) -> AsyncIterator[T]:
        return self._walk(None)

    async def _walk(self, first: PageData[T] | None) -> AsyncIterator[T]:
        seen: set[str] = set()
        if first is None:
            first = await _arun(self._transport, self._load(self._cursor, None))
        for item in first.items:
            yield item
        cursor = first.next_cursor
        while cursor is not None:
            if cursor in seen:
                raise _repeat()
            seen.add(cursor)
            page = await _arun(self._transport, self._load(cursor, first))
            for item in page.items:
                yield item
            cursor = page.next_cursor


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
            "INVALID_CONFIG", detail="Pass both organization_id and project_id, or neither."
        )
    if access_token is not None and organization_id is None:
        raise LearningError(
            "INVALID_CONFIG", detail="An access token needs organization_id and project_id."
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


class _Sync:
    def __init__(self, transport: SyncTransport) -> None:
        self._transport = transport

    def _call(self, op: Op[T]) -> T:
        return _run(self._transport, op)

    def _page(self, load: Loader[T], cursor: str | None) -> Page[T]:
        def run(op: Op[PageData[T]]) -> PageData[T]:
            return _run(self._transport, op)

        return Page(run(load(cursor, None)), load, run)


class Capture(_Sync):
    def __init__(self, transport: SyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = CaptureOps(core)

    def create_token(
        self,
        *,
        user_id: str,
        user_name: str | None = None,
        learning_space_ids: Sequence[str] | None = None,
        resume: str | None = None,
    ) -> CaptureToken:
        """Mint a capture token for one of your app's users, from your verified session.

        Pass the browser's previous token as ``resume`` to continue its Trajectory. When that
        Trajectory has closed, or the token is not one this server minted for this user, a new
        Trajectory starts.
        """
        return self._call(self._ops.create_token(user_id, user_name, learning_space_ids, resume))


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

    def get_revision(self, revision: RevisionRef) -> EvidenceRevision:
        return self._call(self._ops.get_revision(revision))

    def list_ranges(
        self, revision: RevisionRef, *, limit: int | None = None, cursor: str | None = None
    ) -> Page[EvidenceRange]:
        return self._page(self._ops.list_ranges(revision, limit), cursor)

    def list_events(
        self, revision: RevisionRef, *, limit: int | None = None, cursor: str | None = None
    ) -> Page[EvidenceEvent]:
        return self._page(self._ops.list_events(revision, limit), cursor)

    def get_event(self, revision: RevisionRef, event_id: str) -> EvidenceEvent:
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

    def list(self, *, limit: int | None = None, cursor: str | None = None) -> Page[Workflow]:
        return self._page(self._ops.list(limit), cursor)

    def get(self, workflow_id: str) -> Workflow:
        return self._call(self._ops.get(workflow_id))

    def list_occurrences(
        self, workflow_id: str, *, limit: int | None = None, cursor: str | None = None
    ) -> Page[WorkflowOccurrence]:
        return self._page(self._ops.list_occurrences(workflow_id, limit), cursor)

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


class Skills(_Sync):
    def __init__(self, transport: SyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = SkillsOps(core)

    def get(self, workflow_id: str) -> Skill:
        return self._call(self._ops.get(workflow_id))

    def get_checkpoint(
        self, workflow_id: str, *, version: int, files_digest: str
    ) -> SkillCheckpoint:
        return self._call(self._ops.get_checkpoint(workflow_id, version, files_digest))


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
        limit: int | None = None,
        cursor: str | None = None,
    ) -> Page[TrajectoryEvent]:
        return self._page(self._ops.list_events(trajectory_id, order, limit), cursor)

    def get_atif(self, trajectory_id: str) -> TrajectoryAtif:
        return self._call(self._ops.get_atif(trajectory_id))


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


class _Async:
    def __init__(self, transport: AsyncTransport) -> None:
        self._transport = transport

    async def _call(self, op: Op[T]) -> T:
        return await _arun(self._transport, op)

    def _page(self, load: Loader[T], cursor: str | None) -> AsyncPageRequest[T]:
        return AsyncPageRequest(self._transport, load, cursor)


class AsyncCapture(_Async):
    def __init__(self, transport: AsyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = CaptureOps(core)

    async def create_token(
        self,
        *,
        user_id: str,
        user_name: str | None = None,
        learning_space_ids: Sequence[str] | None = None,
        resume: str | None = None,
    ) -> CaptureToken:
        return await self._call(
            self._ops.create_token(user_id, user_name, learning_space_ids, resume)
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

    async def get_revision(self, revision: RevisionRef) -> EvidenceRevision:
        return await self._call(self._ops.get_revision(revision))

    def list_ranges(
        self, revision: RevisionRef, *, limit: int | None = None, cursor: str | None = None
    ) -> AsyncPageRequest[EvidenceRange]:
        return self._page(self._ops.list_ranges(revision, limit), cursor)

    def list_events(
        self, revision: RevisionRef, *, limit: int | None = None, cursor: str | None = None
    ) -> AsyncPageRequest[EvidenceEvent]:
        return self._page(self._ops.list_events(revision, limit), cursor)

    async def get_event(self, revision: RevisionRef, event_id: str) -> EvidenceEvent:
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
        self, *, limit: int | None = None, cursor: str | None = None
    ) -> AsyncPageRequest[Workflow]:
        return self._page(self._ops.list(limit), cursor)

    async def get(self, workflow_id: str) -> Workflow:
        return await self._call(self._ops.get(workflow_id))

    def list_occurrences(
        self, workflow_id: str, *, limit: int | None = None, cursor: str | None = None
    ) -> AsyncPageRequest[WorkflowOccurrence]:
        return self._page(self._ops.list_occurrences(workflow_id, limit), cursor)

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


class AsyncSkills(_Async):
    def __init__(self, transport: AsyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = SkillsOps(core)

    async def get(self, workflow_id: str) -> Skill:
        return await self._call(self._ops.get(workflow_id))

    async def get_checkpoint(
        self, workflow_id: str, *, version: int, files_digest: str
    ) -> SkillCheckpoint:
        return await self._call(self._ops.get_checkpoint(workflow_id, version, files_digest))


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
        limit: int | None = None,
        cursor: str | None = None,
    ) -> AsyncPageRequest[TrajectoryEvent]:
        return self._page(self._ops.list_events(trajectory_id, order, limit), cursor)

    async def get_atif(self, trajectory_id: str) -> TrajectoryAtif:
        return await self._call(self._ops.get_atif(trajectory_id))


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
        self.graph = AsyncGraph(transport, core)
        self.trajectories = AsyncTrajectories(transport, core)

    async def aclose(self) -> None:
        await self._transport.aclose()

    async def __aenter__(self) -> AsyncLearningSdk:
        return self

    async def __aexit__(self, *_: object) -> None:
        await self.aclose()
