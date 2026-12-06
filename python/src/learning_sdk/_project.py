from __future__ import annotations

import re
from typing import Any

from ._errors import LearningError
from ._http import Api, Credential, Transport, refusal, segment

_READ_LIMIT = 1024 * 1024
MIB = 1024 * 1024


class Project:
    """The request core for one Project: the validated base path and bounded JSON reads."""

    def __init__(
        self,
        *,
        app_api_url: str,
        organization_id: str,
        project_id: str,
        api_key: Credential,
        timeout: float = 15,
        transport: Transport | None = None,
    ) -> None:
        self.api = Api(app_api_url, api_key, timeout, transport)
        if not (
            isinstance(organization_id, str)
            and organization_id
            and isinstance(project_id, str)
            and re.fullmatch(r"[1-9][0-9]{0,9}", project_id)
        ):
            raise LearningError("INVALID_CONFIG", status=500)
        self.root = (
            f"/api/v2/organizations/{segment(organization_id)}"
            f"/projects/{segment(project_id)}"
        )

    def read(
        self,
        path: str,
        query: dict[str, str | int | None] | None = None,
        limit: int = _READ_LIMIT,
    ) -> Any:
        reply = self.api.send("GET", path, query=query or {}, limit=limit)
        if not reply.ok:
            raise refusal(reply)
        return reply.data
