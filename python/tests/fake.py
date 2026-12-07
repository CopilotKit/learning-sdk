"""An in-process Intelligence for the tests, over httpx.MockTransport."""

from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any

import httpx

from learning_sdk import AsyncLearningSdk, LearningSdk

ROOT = "/api/v2/organizations/org_1/projects/42"
Route = Callable[[httpx.Request], httpx.Response]


def reply(status: int, body: Any = None, **headers: str) -> httpx.Response:
    if body is None:
        return httpx.Response(status, headers=headers)
    return httpx.Response(status, json=body, headers=headers)


def _path(request: httpx.Request) -> str:
    """The path as sent, with its percent-encoding."""
    return request.url.raw_path.decode("ascii").split("?")[0]


def body(request: httpx.Request) -> Any:
    return json.loads(request.content.decode())


class Fake:
    """Answers each ``"METHOD /path"`` with its route. The Project lookup is answered by default."""

    def __init__(self, routes: dict[str, Route | httpx.Response] | None = None) -> None:
        self.routes: dict[str, Route | httpx.Response] = {
            "GET /api/v2/runtime/project": reply(200, {"organizationId": "org_1", "projectId": 42}),
            **(routes or {}),
        }
        self.calls: list[httpx.Request] = []

    def handle(self, request: httpx.Request) -> httpx.Response:
        request.read()
        self.calls.append(request)
        route = self.routes.get(f"{request.method} {_path(request)}")
        if route is None:
            return reply(404, {"code": "NOT_FOUND"})
        return route(request) if callable(route) else route

    def paths(self) -> list[str]:
        return [f"{call.method} {_path(call)}" for call in self.calls]

    def sync(self, **options: Any) -> LearningSdk:
        options.setdefault("api_key", "key")
        client = httpx.Client(transport=httpx.MockTransport(self.handle))
        return LearningSdk(http_client=client, **options)

    def async_(self, **options: Any) -> AsyncLearningSdk:
        options.setdefault("api_key", "key")

        async def handle(request: httpx.Request) -> httpx.Response:
            await request.aread()
            return self.handle(request)

        client = httpx.AsyncClient(transport=httpx.MockTransport(handle))
        return AsyncLearningSdk(http_client=client, **options)
