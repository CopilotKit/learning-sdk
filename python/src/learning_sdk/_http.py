from __future__ import annotations

import inspect
import json
import re
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal, Union
from urllib.parse import quote, urlsplit

import httpx

from ._errors import LearningError, LearningErrorCode

_LOOPBACK = {"127.0.0.1", "::1", "localhost"}
_TOKEN = re.compile(r"[\x21-\x7e]+")
_SERVER_CODE = re.compile(r"[A-Z][A-Z0-9_]{0,127}")
_REQUEST_ID = re.compile(r"[\x21-\x7e]{1,128}")
_NOT_ENTITLED = re.compile(r"(^|_)(LICENSE|ENTITLEMENT|NOT_ENABLED)(_|$)")

TokenSource = Union[str, Callable[[], str]]
"""A static token, or a function that returns the current one before every request."""
AsyncTokenSource = Union[str, Callable[[], Union[str, Awaitable[str]]]]


def endpoint(value: object, websocket: bool) -> str | None:
    """A trusted endpoint without credentials, query or fragment, or None if it is unsafe."""
    if not isinstance(value, str):
        return None
    try:
        url = urlsplit(value)
        host = url.hostname
        url.port  # Raises ValueError for an invalid port.
    except (ValueError, TypeError):
        return None
    secure, local = ("wss", "ws") if websocket else ("https", "http")
    if (
        not host
        or not (url.scheme == secure or (host in _LOOPBACK and url.scheme == local))
        or url.username is not None
        or url.password is not None
        or "?" in value
        or "#" in value
    ):
        return None
    return f"{url.scheme}://{url.netloc.lower()}{url.path}".rstrip("/")


def invalid_argument(detail: str) -> LearningError:
    return LearningError("INVALID_ARGUMENT", detail=detail)


def text(value: object, name: str) -> str:
    if not isinstance(value, str) or not value:
        raise invalid_argument(f"{name} is required.")
    return value


def segment(value: object, name: str) -> str:
    """One URL path segment: a required non-empty string, percent-encoded."""
    identifier = text(value, name)
    if identifier in (".", ".."):
        raise invalid_argument(f"{name} is not a valid path segment.")
    try:
        return quote(identifier, safe="")
    except UnicodeEncodeError:
        raise invalid_argument(f"{name} is not a valid path segment.") from None


@dataclass
class Request:
    method: Literal["GET", "POST", "PUT", "PATCH", "DELETE"]
    path: str
    query: Mapping[str, str | int | None] = field(default_factory=dict)
    headers: Mapping[str, str] = field(default_factory=dict)
    body: Any = None
    expect: Literal["json", "none", "bytes"] = "json"
    limit: int = 8192
    media_types: Sequence[str] = ()
    allow_not_modified: bool = False
    response_headers: Sequence[str] = ()


@dataclass
class Reply:
    status: int
    ok: bool
    data: Any
    request_id: str | None
    headers: Mapping[str, str] = field(default_factory=dict)


def code_for(status: int, server_code: str | None) -> LearningErrorCode:
    if server_code is not None and _NOT_ENTITLED.search(server_code):
        return "NOT_ENTITLED"
    if status == 409 and server_code == "IDEMPOTENCY_KEY_CONFLICT":
        return "IDEMPOTENCY_CONFLICT"
    if status == 409 and server_code == "TRAJECTORY_NOT_SEALED":
        return "TRAJECTORY_NOT_SEALED"
    if status == 409 and server_code == "TRAJECTORY_CLOSED":
        return "TRAJECTORY_CLOSED"
    if status == 413 and server_code == "TRAJECTORY_ATIF_TOO_LARGE":
        return "TRAJECTORY_TOO_LARGE"
    if status == 401:
        return "UNAUTHORIZED"
    if status == 403:
        return "FORBIDDEN"
    if status in (404, 410):
        return "NOT_FOUND"
    if status == 408:
        return "TIMEOUT"
    if status in (409, 412):
        return "CONFLICT"
    if status == 429:
        return "RATE_LIMITED"
    if status >= 500:
        return "SERVER_ERROR"
    return "INVALID_ARGUMENT"


def _metadata(value: object) -> tuple[str | None, bool | None]:
    if not isinstance(value, dict):
        return None, None
    code = value.get("code")
    retryable = value.get("retryable")
    return (
        code if isinstance(code, str) and _SERVER_CODE.fullmatch(code) else None,
        retryable if isinstance(retryable, bool) else None,
    )


def refusal(reply: Reply) -> LearningError:
    """The error for a refused request. Only a plain uppercase server code is kept."""
    code, retryable = _metadata(reply.data)
    if code is None and retryable is None and isinstance(reply.data, dict):
        code, retryable = _metadata(reply.data.get("error"))
    public = code_for(reply.status, code)
    by_status = public == "TRAJECTORY_NOT_SEALED" or (
        public != "NOT_ENTITLED" and (reply.status in (408, 429) or reply.status >= 500)
    )
    return LearningError(
        public,
        status=reply.status,
        server_code=code,
        retryable=False
        if public == "IDEMPOTENCY_CONFLICT"
        else (retryable if retryable is not None else by_status),
        request_id=reply.request_id,
    )


def _valid_token(token: object) -> str:
    if not isinstance(token, str) or not _TOKEN.fullmatch(token):
        raise LearningError(
            "UNAUTHORIZED",
            detail="The access token function returned an invalid token.",
        )
    return token


def _url(base: str, request: Request) -> tuple[str, dict[str, str]]:
    params = {key: str(value) for key, value in request.query.items() if value is not None}
    return base + request.path, params


def _headers(token: str, request: Request) -> dict[str, str]:
    headers = {"authorization": f"Bearer {token}", "accept": "application/json"}
    if request.expect == "bytes":
        headers["accept"] = ", ".join(
            (*request.media_types, "application/problem+json", "application/json")
        )
        headers["accept-encoding"] = "identity"
    if request.body is not None:
        headers["content-type"] = "application/json"
    headers.update(request.headers)
    return headers


def _finish(reply: Reply, body: bytes, request: Request) -> Reply:
    if reply.ok and request.expect == "bytes":
        reply.data = body
    elif body:
        try:
            reply.data = json.loads(body.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            pass
    return reply


def _request_id(response: httpx.Response) -> str | None:
    value = response.headers.get("x-request-id")
    return value if value and _REQUEST_ID.fullmatch(value) else None


def _oversized(status: int, request_id: str | None) -> LearningError:
    return LearningError(
        "INVALID_RESPONSE",
        status=status,
        detail="The reply is too large.",
        request_id=request_id,
    )


def _cut_off(status: int, request_id: str | None) -> LearningError:
    return LearningError(
        "INVALID_RESPONSE",
        status=status,
        retryable=True,
        detail="The reply was cut off.",
        request_id=request_id,
    )


def _start(response: httpx.Response, request: Request) -> Reply:
    status = response.status_code
    request_id = _request_id(response)
    binary = request.expect == "bytes"
    conditional = binary and request.allow_not_modified and status == 304
    if 300 <= status < 400 and not conditional:
        raise LearningError(
            "INVALID_RESPONSE",
            status=status,
            detail="Redirects are refused.",
            request_id=request_id,
        )
    if binary and response.is_success:
        media_type = response.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        encoding = response.headers.get("content-encoding", "identity").lower()
        if status != 200 or media_type not in request.media_types or encoding != "identity":
            raise LearningError(
                "INVALID_RESPONSE",
                status=status,
                detail="The download has an unexpected status or content type.",
                request_id=request_id,
            )
    headers = {
        name: response.headers[name]
        for name in request.response_headers
        if name in response.headers
    }
    return Reply(status, response.is_success, None, request_id, headers)


class SyncTransport:
    """Bounded requests with no redirects, over one httpx.Client."""

    def __init__(
        self, base: str, token: TokenSource, timeout: float, client: httpx.Client | None
    ) -> None:
        self.base = base
        self._token = token
        self._timeout = timeout
        self._client = client or httpx.Client(follow_redirects=False)

    def _bearer(self) -> str:
        if isinstance(self._token, str):
            return self._token
        try:
            return _valid_token(self._token())
        except LearningError:
            raise
        except Exception:
            raise LearningError(
                "UNAUTHORIZED", detail="The access token function failed."
            ) from None

    def send(self, request: Request) -> Reply:
        url, params = _url(self.base, request)
        headers = _headers(self._bearer(), request)
        content = None if request.body is None else request.body.encode("utf-8")
        try:
            with self._client.stream(
                request.method,
                url,
                params=params,
                headers=headers,
                auth=None,  # Preserve the SDK bearer token on a caller-provided client.
                content=content,
                timeout=self._timeout,
                follow_redirects=False,
            ) as response:
                reply = _start(response, request)
                if (request.expect == "none" and reply.ok) or reply.status == 304:
                    return reply
                limit = 8192 if request.expect == "bytes" and not reply.ok else request.limit
                body = bytearray()
                try:
                    for chunk in response.iter_bytes():
                        if len(body) + len(chunk) > limit:
                            if reply.ok:
                                raise _oversized(reply.status, reply.request_id)
                            break
                        body.extend(chunk)
                except httpx.HTTPError:
                    if reply.ok:
                        raise _cut_off(reply.status, reply.request_id) from None
                if reply.ok and not body:
                    raise _cut_off(reply.status, reply.request_id)
                return _finish(reply, bytes(body), request)
        except LearningError:
            raise
        except httpx.TimeoutException:
            raise LearningError("TIMEOUT", retryable=True) from None
        except httpx.HTTPError:
            raise LearningError("NETWORK_ERROR", retryable=True) from None

    def close(self) -> None:
        self._client.close()


class AsyncTransport:
    """The async twin of SyncTransport, over one httpx.AsyncClient."""

    def __init__(
        self,
        base: str,
        token: AsyncTokenSource,
        timeout: float,
        client: httpx.AsyncClient | None,
    ) -> None:
        self.base = base
        self._token = token
        self._timeout = timeout
        self._client = client or httpx.AsyncClient(follow_redirects=False)

    async def _bearer(self) -> str:
        if isinstance(self._token, str):
            return self._token
        try:
            value = self._token()
            if inspect.isawaitable(value):
                value = await value
            return _valid_token(value)
        except LearningError:
            raise
        except Exception:
            raise LearningError(
                "UNAUTHORIZED", detail="The access token function failed."
            ) from None

    async def send(self, request: Request) -> Reply:
        url, params = _url(self.base, request)
        headers = _headers(await self._bearer(), request)
        content = None if request.body is None else request.body.encode("utf-8")
        try:
            async with self._client.stream(
                request.method,
                url,
                params=params,
                headers=headers,
                auth=None,  # Preserve the SDK bearer token on a caller-provided client.
                content=content,
                timeout=self._timeout,
                follow_redirects=False,
            ) as response:
                reply = _start(response, request)
                if (request.expect == "none" and reply.ok) or reply.status == 304:
                    return reply
                limit = 8192 if request.expect == "bytes" and not reply.ok else request.limit
                body = bytearray()
                try:
                    async for chunk in response.aiter_bytes():
                        if len(body) + len(chunk) > limit:
                            if reply.ok:
                                raise _oversized(reply.status, reply.request_id)
                            break
                        body.extend(chunk)
                except httpx.HTTPError:
                    if reply.ok:
                        raise _cut_off(reply.status, reply.request_id) from None
                if reply.ok and not body:
                    raise _cut_off(reply.status, reply.request_id)
                return _finish(reply, bytes(body), request)
        except LearningError:
            raise
        except httpx.TimeoutException:
            raise LearningError("TIMEOUT", retryable=True) from None
        except httpx.HTTPError:
            raise LearningError("NETWORK_ERROR", retryable=True) from None

    async def aclose(self) -> None:
        await self._client.aclose()
