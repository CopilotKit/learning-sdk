from __future__ import annotations

import http.client
import json
import urllib.error
import urllib.request
from collections.abc import Callable
from typing import Any, Protocol
from urllib.parse import urlsplit

_RESPONSE_LIMIT = 8192
_LOOPBACK = {"127.0.0.1", "::1", "localhost"}


class HttpResponse(Protocol):
    @property
    def status(self) -> int | None: ...

    def read(self, size: int = ..., /) -> bytes: ...


Transport = Callable[[urllib.request.Request, float], HttpResponse]


class _RefuseRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(
        self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str
    ) -> None:
        fp.close()
        raise OSError("Redirect refused")


_opener = urllib.request.build_opener(_RefuseRedirects)


def _default_transport(request: urllib.request.Request, timeout: float) -> HttpResponse:
    try:
        response: HttpResponse = _opener.open(request, timeout=timeout)
        return response
    except urllib.error.HTTPError as error:
        return error  # An HTTP error response still carries the problem body.


def endpoint(value: str, websocket: bool) -> str:
    try:
        url = urlsplit(value)
        host = url.hostname
        url.port  # Raises ValueError for an invalid port.
    except (ValueError, TypeError):
        raise ValueError("Invalid endpoint") from None
    secure, local = ("wss", "ws") if websocket else ("https", "http")
    loopback = host in _LOOPBACK
    if (
        not host
        or not (url.scheme == secure or (loopback and url.scheme == local))
        or url.username is not None
        or url.password is not None
        or url.query
        or url.fragment
        or "?" in value
        or "#" in value
    ):
        raise ValueError("Invalid endpoint")
    return f"{url.scheme}://{url.netloc.lower()}{url.path}".rstrip("/")


class ResponseBodyUnavailable(Exception):
    """An HTTP status arrived, but the body was empty, cut off or unreadable."""

    def __init__(self, status: int) -> None:
        super().__init__(status)
        self.status = status


def _read_json(response: HttpResponse) -> Any:
    # http.client returns a short read without error when the peer closes before
    # Content-Length, so compare against the declared length.
    expected = getattr(response, "length", None)
    body = response.read(_RESPONSE_LIMIT + 1)
    if len(body) > _RESPONSE_LIMIT:
        return None
    if not body or (isinstance(expected, int) and len(body) < expected):
        raise EOFError
    try:
        return json.loads(body.decode("utf-8"), parse_constant=_refuse_constant)
    except (ValueError, RecursionError):
        return None


def _refuse_constant(name: str) -> Any:
    raise ValueError(name)


def post_json(
    url: str,
    data: bytes,
    api_key: str,
    timeout: float,
    transport: Transport | None = None,
    *,
    require_body: bool = False,
) -> tuple[int, Any]:
    """Send one request without redirects and release the bounded response body."""
    request = urllib.request.Request(
        url,
        data=data,
        method="POST",
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
    )
    response = (transport or _default_transport)(request, timeout)
    try:
        status = response.status
        if status is None:
            raise OSError("No HTTP response status")
        try:
            return status, _read_json(response)
        except (EOFError, OSError, http.client.HTTPException):
            if require_body:
                raise ResponseBodyUnavailable(status) from None
            return status, None
    finally:
        close = getattr(response, "close", None)
        if callable(close):
            close()
