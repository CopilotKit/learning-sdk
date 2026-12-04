from __future__ import annotations

import http.client
import json
import re
from collections.abc import Sequence
from typing import Any, TypedDict

from ._event import utf16_length
from ._http import Transport, endpoint, post_json

# Matches src/capture/server.ts.
_DEFAULT_TIMEOUT = 15.0
# The UUID pattern of zod 4's z.uuid(): RFC 9562 versions 1 to 8, plus the nil and max UUIDs.
_UUID = re.compile(
    r"^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}"
    r"|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
)
_CONTAINER_ID = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
# The characters that JavaScript's String.prototype.trim removes.
_JS_SPACE = "\t\n\v\f\r                  　﻿"


class TrajectoryGrantError(Exception):
    """A grant failure. Its status and code are safe to return from the host's grant route."""

    def __init__(self, status: int, code: str) -> None:
        super().__init__(code)
        self.status = status
        self.code = code


class Realtime(TypedDict):
    clientUrl: str
    topic: str


class TrajectoryGrant(TypedDict):
    joinToken: str
    realtime: Realtime


def _bounded_text(value: Any, maximum: int) -> str | None:
    if not isinstance(value, str):
        return None
    text = value.strip(_JS_SPACE)
    return text if 1 <= utf16_length(text) <= maximum else None


def _upstream_error(status: int, body: Any) -> TrajectoryGrantError:
    error = body.get("error") if isinstance(body, dict) else None
    code = error.get("code") if isinstance(error, dict) else None
    if not isinstance(code, str):
        code = None
    if status == 409 and code in ("TRAJECTORY_CLOSED", "TRAJECTORY_APP_USER_CONFLICT"):
        return TrajectoryGrantError(status, code)
    if status == 503 and code == "TRAJECTORIES_ENTITLEMENT_UNAVAILABLE":
        return TrajectoryGrantError(status, "ENTITLEMENT_UNAVAILABLE")
    if status == 403 and code in (
        "TRAJECTORIES_NOT_ENABLED",
        "MARKETPLACE_LICENSE_REQUIRED",
    ):
        return TrajectoryGrantError(status, code)
    if status == 429:
        return TrajectoryGrantError(status, "RATE_LIMIT_EXCEEDED")
    return TrajectoryGrantError(status, "CONNECTION_FAILED")


class TrajectoryGrantIssuer:
    """Mint one-use capture grants for users that the host server has verified.

    The host supplies the user and any container assignment from its authenticated session,
    and reads only the trajectory ID from the browser. ``app_api_url`` is the Intelligence base
    URL. ``gateway_url`` is the public realtime socket endpoint, including its ``/client`` path.
    Keep ``api_key`` in the server process.
    """

    def __init__(
        self,
        *,
        app_api_url: str,
        gateway_url: str,
        api_key: str,
        timeout: float = _DEFAULT_TIMEOUT,
        transport: Transport | None = None,
    ) -> None:
        try:
            self._url = f"{endpoint(app_api_url, False)}/api/trajectories/join"
            self._client_url = endpoint(gateway_url, True)
        except ValueError:
            raise TrajectoryGrantError(500, "INVALID_CAPTURE_CONFIG") from None
        if not isinstance(api_key, str) or not api_key.strip(_JS_SPACE):
            raise TrajectoryGrantError(500, "INVALID_CAPTURE_CONFIG")
        self._api_key = api_key
        self._timeout = timeout
        self._transport = transport

    def issue(
        self,
        *,
        trajectory_id: str,
        app_user_id: str,
        app_user_name: str | None = None,
        learning_container_ids: Sequence[str] | None = None,
    ) -> TrajectoryGrant:
        """Return the grant JSON for the browser capture, or raise TrajectoryGrantError."""
        payload = self._payload(
            trajectory_id, app_user_id, app_user_name, learning_container_ids
        )
        try:
            status, body = post_json(
                self._url,
                json.dumps(payload).encode("utf-8"),
                self._api_key,
                self._timeout,
                self._transport,
            )
        except (OSError, http.client.HTTPException, ValueError):
            raise TrajectoryGrantError(503, "CONNECTION_FAILED") from None

        if not 200 <= status < 300:
            raise _upstream_error(status, body)
        grant_id = body.get("trajectoryId") if isinstance(body, dict) else None
        token = (
            _bounded_text(body.get("joinToken"), 4096)
            if isinstance(body, dict)
            else None
        )
        if (
            token is None
            or not isinstance(grant_id, str)
            or not _UUID.fullmatch(grant_id)
            or grant_id != payload["trajectoryId"]
        ):
            raise TrajectoryGrantError(502, "INVALID_GRANT")
        return {
            "joinToken": token,
            "realtime": {
                "clientUrl": self._client_url,
                "topic": f"trajectory:{grant_id}",
            },
        }

    @staticmethod
    def _payload(
        trajectory_id: object,
        app_user_id: object,
        app_user_name: object,
        learning_container_ids: object,
    ) -> dict[str, Any]:
        invalid = TrajectoryGrantError(400, "VALIDATION_ERROR")
        if not isinstance(trajectory_id, str) or not _UUID.fullmatch(trajectory_id):
            raise invalid
        user_id = _bounded_text(app_user_id, 255)
        if user_id is None:
            raise invalid
        payload: dict[str, Any] = {"trajectoryId": trajectory_id, "appUserId": user_id}
        if app_user_name is not None:
            user_name = _bounded_text(app_user_name, 255)
            if user_name is None:
                raise invalid
            payload["appUserName"] = user_name
        if learning_container_ids is not None:
            if isinstance(learning_container_ids, (str, bytes)) or not isinstance(
                learning_container_ids, Sequence
            ):
                raise invalid
            if len(learning_container_ids) > 100:
                raise invalid
            ids = []
            for value in learning_container_ids:
                item = _bounded_text(value, 64)
                if item is None or not _CONTAINER_ID.fullmatch(item):
                    raise invalid
                ids.append(item)
            payload["learningContainerIds"] = ids
        return payload
