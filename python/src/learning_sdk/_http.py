from __future__ import annotations

import http.client
import importlib.metadata
import json
import re
import sys
import urllib.error
import urllib.request
from collections.abc import Callable
from typing import Any, Protocol
from urllib.parse import urlsplit

_RESPONSE_LIMIT = 8192
_LOOPBACK = {"127.0.0.1", "::1", "localhost"}


def _token(value: str) -> str:
    """Keep header parts to bounded ASCII tokens, whatever the environment reports."""
    return re.sub(r"[^A-Za-z0-9._+-]", "", value)[:32]


def _sdk_header() -> str:
    try:
        version = _token(importlib.metadata.version("learning-sdk")) or "unknown"
    except importlib.metadata.PackageNotFoundError:
        version = "unknown"
    python = "%d.%d.%d" % sys.version_info[:3]
    return f"learning-sdk-py/{version} (python/{python})"


# Names the SDK on each request, for Intelligence ingest telemetry.
SDK_HEADER = ("X-Learning-SDK", _sdk_header())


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


def _read_json(response: HttpResponse) -> Any:
    try:
        body = response.read(_RESPONSE_LIMIT + 1)
        if not body or len(body) > _RESPONSE_LIMIT:
            return None
        return json.loads(body.decode("utf-8"), parse_constant=_refuse_constant)
    except (OSError, http.client.HTTPException, ValueError, RecursionError):
        return None


def _refuse_constant(name: str) -> Any:
    raise ValueError(name)


def post_json(
    url: str,
    data: bytes,
    api_key: str,
    timeout: float,
    transport: Transport | None = None,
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
            SDK_HEADER[0]: SDK_HEADER[1],
        },
    )
    response = (transport or _default_transport)(request, timeout)
    try:
        status = response.status
        if status is None:
            raise OSError("No HTTP response status")
        return status, _read_json(response)
    finally:
        close = getattr(response, "close", None)
        if callable(close):
            close()
