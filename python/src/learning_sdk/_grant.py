from __future__ import annotations

import json
from collections.abc import Sequence
from typing import Any, TypedDict

from ._errors import LearningError, LearningErrorCode
from ._http import Api, Credential, Transport, endpoint, refusal

_DEFAULT_TIMEOUT = 15.0


class Realtime(TypedDict):
    clientUrl: str
    topic: str


class TrajectoryGrant(TypedDict):
    joinToken: str
    realtime: Realtime


def _upstream_error(status: int, server_code: str | None) -> LearningError:
    # The codes a host route may pass on to the browser. Anything else becomes CONNECTION_FAILED,
    # so an arbitrary upstream string never reaches a page.
    code: LearningErrorCode = "CONNECTION_FAILED"
    if status == 400:
        code = "VALIDATION_ERROR"
    elif status == 409 and server_code in (
        "TRAJECTORY_CLOSED",
        "TRAJECTORY_APP_USER_CONFLICT",
    ):
        code = server_code  # type: ignore[assignment]
    elif status == 503 and server_code == "TRAJECTORIES_ENTITLEMENT_UNAVAILABLE":
        code = "ENTITLEMENT_UNAVAILABLE"
    elif status == 503 and server_code == "MARKETPLACE_LICENSE_REQUIRED":
        code = server_code  # type: ignore[assignment]
    elif status == 403 and server_code == "TRAJECTORIES_NOT_ENABLED":
        code = server_code  # type: ignore[assignment]
    elif status == 429:
        code = "RATE_LIMIT_EXCEEDED"
    return LearningError(code, status=status, retryable=status >= 500 or status == 429)


class TrajectoryGrantIssuer:
    """Mint one-use capture grants for users that the host server has verified.

    The host supplies the user and any container assignment from its authenticated session,
    and reads only the trajectory ID from the browser. ``app_api_url`` is the Intelligence base
    URL. ``gateway_url`` is the public realtime socket endpoint, including its ``/client`` path.
    ``api_key`` is a Project key kept in the server process, or a function that returns a
    token. The errors carry a ``status`` and ``code`` that the host route can return unchanged.
    """

    def __init__(
        self,
        *,
        app_api_url: str,
        gateway_url: str,
        api_key: Credential,
        timeout: float = _DEFAULT_TIMEOUT,
        transport: Transport | None = None,
    ) -> None:
        try:
            self._client_url = endpoint(gateway_url, True)
        except ValueError:
            raise LearningError("INVALID_CONFIG", status=500) from None
        self._api = Api(app_api_url, api_key, timeout, transport)

    def issue(
        self,
        *,
        trajectory_id: str,
        end_user_id: str,
        app_user_name: str | None = None,
        learning_container_ids: Sequence[str] | None = None,
    ) -> TrajectoryGrant:
        """Return the grant JSON for the browser capture, or raise LearningError."""
        if not (
            isinstance(trajectory_id, str)
            and trajectory_id
            and isinstance(end_user_id, str)
            and end_user_id.strip()
        ):
            raise LearningError("VALIDATION_ERROR", status=400)
        payload: dict[str, Any] = {
            "trajectoryId": trajectory_id,
            "endUserId": end_user_id,
        }
        if app_user_name is not None:
            payload["appUserName"] = app_user_name
        if learning_container_ids is not None:
            payload["learningContainerIds"] = list(learning_container_ids)
        try:
            reply = self._api.send(
                "POST",
                "/api/trajectories/join",
                body=json.dumps(payload).encode("utf-8"),
            )
        except LearningError as error:
            if error.code == "CREDENTIAL_UNAVAILABLE":
                raise
            if error.code in ("INVALID_RESPONSE", "RESPONSE_TOO_LARGE"):
                raise LearningError("INVALID_GRANT", status=502) from None
            raise LearningError(
                "CONNECTION_FAILED", status=503, retryable=True
            ) from None
        if not reply.ok:
            raise _upstream_error(reply.status, refusal(reply).server_code)
        body = reply.data if isinstance(reply.data, dict) else {}
        token = body.get("joinToken")
        if (
            not isinstance(token, str)
            or not 0 < len(token) <= 4096
            or body.get("trajectoryId") != trajectory_id
        ):
            raise LearningError("INVALID_GRANT", status=502)
        return {
            "joinToken": token,
            "realtime": {
                "clientUrl": self._client_url,
                "topic": f"trajectory:{trajectory_id}",
            },
        }
