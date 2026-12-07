from __future__ import annotations

import http.client
import json
import re
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any, Protocol
from urllib.parse import quote, urlencode, urlsplit

from ._errors import LearningError, LearningErrorCode

_DEFAULT_LIMIT = 8192
_LOOPBACK = {"127.0.0.1", "::1", "localhost"}
_TOKEN = re.compile(r"[\x21-\x7e]+")
_SERVER_CODE = re.compile(r"[A-Z][A-Z0-9_]{0,127}")

Credential = str | Callable[[], str]
"""A static key or token, or a function that returns the current one on every request."""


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
    """Validate a trusted host's configured endpoint before a credential is sent to it."""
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


def segment(value: object) -> str:
    """One URL path segment. A required non-empty string, percent-encoded."""
    if not isinstance(value, str) or not value:
        raise LearningError("INVALID_REQUEST", status=400)
    return quote(value, safe="")


@dataclass
class Reply:
    status: int
    ok: bool
    data: Any  # The parsed JSON body, or None when there was none or it was not JSON.


def _refuse_constant(name: str) -> Any:
    raise ValueError(name)


def _credential(source: Credential) -> Callable[[], str]:
    def check(token: object) -> str:
        if not isinstance(token, str) or not _TOKEN.fullmatch(token):
            raise LearningError("CREDENTIAL_UNAVAILABLE", status=500)
        return token

    if isinstance(source, str):
        if not _TOKEN.fullmatch(source):
            raise LearningError("INVALID_CONFIG", status=500)
        return lambda: source
    if not callable(source):
        raise LearningError("INVALID_CONFIG", status=500)

    def provide() -> str:
        try:
            token = source()
        except Exception:
            raise LearningError("CREDENTIAL_UNAVAILABLE", status=500) from None
        return check(token)

    return provide


def _timed_out(error: BaseException) -> bool:
    return isinstance(error, TimeoutError) or isinstance(
        getattr(error, "reason", None), TimeoutError
    )


class Api:
    """Validates the endpoint and credential once, then sends bounded requests with no redirects."""

    def __init__(
        self,
        app_api_url: str,
        api_key: Credential,
        timeout: float,
        transport: Transport | None,
        *,
        code: LearningErrorCode = "INVALID_CONFIG",
    ) -> None:
        try:
            self.base = endpoint(app_api_url, False)
        except ValueError:
            raise LearningError(code, status=500) from None
        if (
            isinstance(timeout, bool)
            or not isinstance(timeout, (int, float))
            or timeout <= 0
        ):
            raise LearningError(code, status=500)
        self._token = _credential(api_key)
        self._timeout = timeout
        self._transport = transport

    def send(
        self,
        method: str,
        path: str,
        *,
        query: Mapping[str, str | int | None] | None = None,
        headers: Mapping[str, str] | None = None,
        body: bytes | None = None,
        expect_body: bool = True,
        limit: int = _DEFAULT_LIMIT,
        cut_off: LearningErrorCode = "INVALID_RESPONSE",
    ) -> Reply:
        token = self._token()
        pairs = {k: str(v) for k, v in (query or {}).items() if v is not None}
        url = f"{self.base}{path}" + (f"?{urlencode(pairs)}" if pairs else "")
        request = urllib.request.Request(
            url,
            data=body,
            method=method,
            headers={
                "Authorization": f"Bearer {token}",
                "Accept": "application/json",
                **({"Content-Type": "application/json"} if body is not None else {}),
                **(headers or {}),
            },
        )
        # Only these exceptions are converted. KeyboardInterrupt and asyncio.CancelledError
        # pass through unchanged, so a cancellation never looks like a connection failure.
        try:
            response = (self._transport or _default_transport)(request, self._timeout)
        except (OSError, http.client.HTTPException, ValueError) as error:
            # No reply: the server may or may not have acted on the request.
            if _timed_out(error):
                raise LearningError("TIMEOUT", status=504, retryable=True) from None
            raise LearningError(
                "CONNECTION_FAILED", status=503, retryable=True
            ) from None
        try:
            status = response.status
            if status is None:
                raise LearningError("CONNECTION_FAILED", status=503, retryable=True)
            ok = 200 <= status < 300
            if ok and not expect_body:
                return Reply(status, True, None)
            return self._read(response, status, ok, limit, cut_off)
        finally:
            close = getattr(response, "close", None)
            if callable(close):
                close()

    @staticmethod
    def _read(
        response: HttpResponse,
        status: int,
        ok: bool,
        limit: int,
        cut_off: LearningErrorCode,
    ) -> Reply:
        # http.client returns a short read without error when the peer closes before
        # Content-Length, so compare against the declared length.
        expected = getattr(response, "length", None)
        try:
            raw = response.read(limit + 1)
        except (OSError, http.client.HTTPException):
            if ok:
                raise LearningError(cut_off, status=502, retryable=True) from None
            return Reply(status, ok, None)
        if len(raw) > limit:
            if ok:
                raise LearningError("RESPONSE_TOO_LARGE", status=502)
            return Reply(status, ok, None)
        short = isinstance(expected, int) and len(raw) < expected
        if ok and (not raw or short):
            raise LearningError(cut_off, status=502, retryable=True)
        try:
            data = json.loads(raw.decode("utf-8"), parse_constant=_refuse_constant)
        except (ValueError, RecursionError):
            data = None
        return Reply(status, ok, data)


def _problem(value: object) -> tuple[str | None, bool | None]:
    # A Problem carries code and retryable at the top; a REST error nests them in "error".
    # Only an uppercase code is kept; free text never is.
    if not isinstance(value, dict):
        return None, None
    code = value.get("code")
    retryable = value.get("retryable")
    return (
        code if isinstance(code, str) and _SERVER_CODE.fullmatch(code) else None,
        retryable if isinstance(retryable, bool) else None,
    )


def refusal(reply: Reply) -> LearningError:
    """The error for a refused request, with the server's own code when it sent a plain one."""
    server_code, retryable = _problem(reply.data)
    if server_code is None and retryable is None and isinstance(reply.data, dict):
        server_code, retryable = _problem(reply.data.get("error"))
    conflict = reply.status == 409 and server_code == "IDEMPOTENCY_KEY_CONFLICT"
    # The ATIF export of a Trajectory that is still open (retry after it seals), or too big.
    code: LearningErrorCode = "REQUEST_REFUSED"
    if conflict:
        code = "IDEMPOTENCY_KEY_CONFLICT"
    elif (reply.status, server_code) in (
        (409, "TRAJECTORY_NOT_SEALED"),
        (413, "TRAJECTORY_ATIF_TOO_LARGE"),
    ):
        code = server_code  # type: ignore[assignment]
    if retryable is None:
        # Without the server's flag, only a timeout, rate limit or server failure may pass later.
        retryable = reply.status in (408, 429) or reply.status >= 500
    return LearningError(
        code,
        status=reply.status,
        retryable=retryable and not conflict,
        server_code=server_code,
    )
