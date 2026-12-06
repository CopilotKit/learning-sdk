from __future__ import annotations

from collections.abc import Callable, Iterator
from typing import Any, Generic, TypedDict, TypeVar, cast

from ._errors import LearningError

T = TypeVar("T")


class Page(TypedDict, Generic[T]):
    """One page of a cursor-paged list."""

    items: list[T]
    # Pass as cursor for the next page. None at the end. An empty page is not the end.
    nextCursor: str | None


def invalid_response() -> LearningError:
    return LearningError("INVALID_RESPONSE", status=502)


def parse_page(data: object, key: str = "items") -> Page[Any]:
    """Read ``{key: [...], nextCursor}``, with ``items`` as the usual key. Anything else is refused."""
    if (
        not isinstance(data, dict)
        or not isinstance(data.get(key), list)
        or not (data.get("nextCursor") is None or isinstance(data["nextCursor"], str))
    ):
        raise invalid_response()
    return cast("Page[Any]", {"items": data[key], "nextCursor": data["nextCursor"]})


def paginate(list_page: Callable[..., Page[T]], /, **options: Any) -> Iterator[T]:
    """Yield every item of a list, following ``nextCursor`` until it is None.

    Pass any list method and its options, for example
    ``paginate(client.list_workflows, limit=50)``. Empty pages do not end the walk. A cursor
    that repeats is refused, so a server fault cannot loop forever.
    """
    seen: set[str] = set()
    cursor: str | None = None
    while True:
        page = list_page(**options, **({} if cursor is None else {"cursor": cursor}))
        yield from page["items"]
        cursor = page["nextCursor"]
        if cursor is None:
            return
        if cursor in seen:
            raise invalid_response()
        seen.add(cursor)
