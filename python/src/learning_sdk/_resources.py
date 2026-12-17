from __future__ import annotations

from collections.abc import AsyncIterator, Generator, Iterator
from typing import Any, Callable, Generic, Literal, TypeVar

from ._errors import LearningError
from ._eval_types import EvalRevision
from ._http import AsyncTransport, SyncTransport
from ._ops import Loader, Op, PageData
from ._types import RevisionRef

T = TypeVar("T")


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
        self,
        data: PageData[T],
        load: Loader[T],
        run: Callable[[Op[PageData[T]]], PageData[T]],
    ) -> None:
        self.items: list[T] = data.items
        self.next_cursor: str | None = data.next_cursor
        self.revision: int | None = data.extra.get("revision")
        self.source: RevisionRef | None = data.extra.get("source")
        self.through_cursor: str | None = data.extra.get("through")
        self.eval_revision: EvalRevision | None = data.extra.get("eval_revision")
        self.coverage_status: Literal["available", "unknown"] | None = data.extra.get(
            "coverage_status"
        )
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
        self.through_cursor: str | None = data.extra.get("through")
        self.eval_revision: EvalRevision | None = data.extra.get("eval_revision")
        self.coverage_status: Literal["available", "unknown"] | None = data.extra.get(
            "coverage_status"
        )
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


class _Sync:
    def __init__(self, transport: SyncTransport) -> None:
        self._transport = transport

    def _call(self, op: Op[T]) -> T:
        return _run(self._transport, op)

    def _page(self, load: Loader[T], cursor: str | None) -> Page[T]:
        def run(op: Op[PageData[T]]) -> PageData[T]:
            return _run(self._transport, op)

        return Page(run(load(cursor, None)), load, run)


class _Async:
    def __init__(self, transport: AsyncTransport) -> None:
        self._transport = transport

    async def _call(self, op: Op[T]) -> T:
        return await _arun(self._transport, op)

    def _page(self, load: Loader[T], cursor: str | None) -> AsyncPageRequest[T]:
        return AsyncPageRequest(self._transport, load, cursor)
