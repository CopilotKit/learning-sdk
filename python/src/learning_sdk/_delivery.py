"""Server SDK resources for Project Skill delivery."""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping
from typing import Any, TypeGuard, TypeVar

from ._delivery_types import (
    Destination,
    DestinationConfig,
    DestinationMode,
    DestinationTargetKind,
    DownloadStatus,
    PluginDownload,
    PluginTarget,
    ProjectRelease,
    ProjectReleaseHead,
    ProjectReleasePreview,
    ProjectReleaseSummary,
    ProjectSettings,
    PublishOperation,
    ReleaseOperation,
    RevokedDestination,
    RollbackOperation,
    SkillBundleDownload,
)
from ._http import (
    AsyncTransport,
    Request,
    SyncTransport,
    invalid_argument,
    refusal,
    segment,
)
from ._ops import Core, Loader, Op, _invalid, _of, _parse_page, _version, write_headers
from ._resources import AsyncPageRequest, Page, _Async, _Sync

_RELEASE_LIMIT = 8 * 1024 * 1024
_ZIP_LIMIT = 32 * 1024 * 1024
_PRODUCT_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}")
_RELEASE_ID = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.I
)
_REVISION = re.compile(r"(?:0|[1-9][0-9]{0,18})")
_DIGEST = re.compile(r"[a-f0-9]{64}")
_ETAG = re.compile(r'"[\x21\x23-\x7e]{1,256}"')
_PLUGIN_NAME = re.compile(r'attachment; filename="([a-z0-9-]+\.zip)"')

T = TypeVar("T")


def _matches(value: object, pattern: re.Pattern[str]) -> TypeGuard[str]:
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def _checked(value: object, name: str, pattern: re.Pattern[str]) -> str:
    if not _matches(value, pattern):
        raise invalid_argument(f"{name} is invalid.")
    return value


def _operation(operation: ReleaseOperation) -> dict[str, str | int]:
    if not isinstance(operation, dict):
        raise invalid_argument("The release operation is invalid.")
    kind = operation.get("kind")
    if kind == "publish-project":
        return {"kind": kind}
    if kind == "rollback-project":
        return {
            "kind": kind,
            "releaseId": _checked(
                operation.get("release_id"), "release_id", _RELEASE_ID
            ),
        }
    if kind == "rollback-skill":
        return {
            "kind": kind,
            "workflowId": _checked(
                operation.get("workflow_id"), "workflow_id", _PRODUCT_ID
            ),
            "releaseId": _checked(
                operation.get("release_id"), "release_id", _RELEASE_ID
            ),
        }
    if kind == "publish-skill":
        return {
            "kind": kind,
            "workflowId": _checked(
                operation.get("workflow_id"), "workflow_id", _PRODUCT_ID
            ),
            "expectedVersion": _version(
                operation.get("expected_version"), "expected_version", minimum=1
            ),
            "filesDigest": _checked(
                operation.get("files_digest"), "files_digest", _DIGEST
            ),
        }
    raise invalid_argument("The release operation is invalid.")


def _download(
    path: str,
    if_none_match: str | None,
    headers: tuple[str, ...],
    *,
    query: Mapping[str, str | int | None] | None = None,
    allow_missing_etag_on_304: bool = False,
) -> Op[tuple[DownloadStatus, str, bytes | None, Mapping[str, str]]]:
    conditional_headers: dict[str, str] = {}
    if if_none_match is not None:
        conditional_headers["if-none-match"] = _checked(
            if_none_match, "if_none_match", _ETAG
        )
    reply = yield Request(
        "GET",
        path,
        headers=conditional_headers,
        query=query or {},
        expect="bytes",
        media_types=("application/zip",),
        allow_not_modified=True,
        response_headers=("etag", *headers),
        limit=_ZIP_LIMIT,
    )
    if not reply.ok and reply.status != 304:
        raise refusal(reply)
    etag = reply.headers.get("etag")
    if etag is None and reply.status == 304 and allow_missing_etag_on_304:
        etag = if_none_match
    if etag is None or not _matches(etag, _ETAG):
        raise _invalid("The ZIP ETag is missing or invalid.")
    if reply.status == 304:
        if etag != if_none_match:
            raise _invalid("The ZIP reply did not match the request.")
        return "not-modified", etag, None, reply.headers
    data = reply.data
    # These archive formats include a manifest and begin with a ZIP local header.
    if (
        not isinstance(data, bytes)
        or len(data) < 30
        or not data.startswith(b"PK\x03\x04")
    ):
        raise _invalid("The reply is not a ZIP archive.")
    return "downloaded", etag, data, reply.headers


def _bundle(
    path: str, if_none_match: str | None, revision_header: str
) -> Op[SkillBundleDownload]:
    status, etag, data, headers = yield from _download(
        path, if_none_match, (revision_header, "x-learning-release-id")
    )
    release_id = headers.get("x-learning-release-id")
    revision = headers.get(revision_header)
    if (
        release_id is None
        or not _matches(release_id, _RELEASE_ID)
        or revision is None
        or not _matches(revision, _REVISION)
    ):
        raise _invalid("The Skill bundle identity is missing or invalid.")
    return SkillBundleDownload(status, etag, data, release_id, revision)


def _runtime_bundle(
    destination_id: str, if_none_match: str | None
) -> Op[SkillBundleDownload]:
    destination = segment(
        _checked(destination_id, "destination_id", _PRODUCT_ID), "destination_id"
    )
    return _bundle(
        f"/api/v2/runtime/agents/{destination}/skill-bundle",
        if_none_match,
        "x-copilotkit-skills-revision",
    )


def _releases_path(root: str) -> str:
    return f"{root}/learning/releases"


def _release_path(root: str, release_id: str) -> str:
    return f"{_releases_path(root)}/{_checked(release_id, 'release_id', _RELEASE_ID)}"


def _settings_path(root: str) -> str:
    return f"{root}/learning/project-settings"


def _destination_path(agent_id: str, destination_id: str) -> Callable[[str], str]:
    agent = segment(_checked(agent_id, "agent_id", _PRODUCT_ID), "agent_id")
    destination = segment(
        _checked(destination_id, "destination_id", _PRODUCT_ID), "destination_id"
    )
    return lambda root: f"{root}/learning/agents/{agent}/destinations/{destination}"


class _ReleaseOps:
    def __init__(self, core: Core) -> None:
        self._core = core

    def list(self, limit: int | None) -> Loader[ProjectReleaseSummary]:
        self._core.require_access_token()
        return self._core.lister(
            _releases_path,
            lambda _first: {},
            lambda data: _parse_page(data, _of(ProjectReleaseSummary)),
            limit,
        )

    def get(self, release_id: str) -> Op[ProjectRelease]:
        self._core.require_access_token()
        return self._core.get(
            lambda root: _release_path(root, release_id),
            {},
            _of(ProjectRelease),
            _RELEASE_LIMIT,
        )

    def head(self) -> Op[ProjectReleaseHead]:
        self._core.require_access_token()
        return self._core.get(
            lambda root: f"{root}/learning/release-head", {}, _of(ProjectReleaseHead)
        )

    def preview(self, operation: ReleaseOperation) -> Op[ProjectReleasePreview]:
        self._core.require_access_token()
        return self._core.get(
            lambda root: f"{root}/learning/release-preview",
            _operation(operation),
            _of(ProjectReleasePreview),
        )

    def save(
        self,
        operation: ReleaseOperation,
        action: str,
        expected_registry_revision: str,
        idempotency_key: str,
        reviewed_manifest_digest: str | None,
    ) -> Op[ProjectRelease]:
        self._core.require_access_token()
        change = _operation(operation)
        if change["kind"] not in (f"{action}-project", f"{action}-skill"):
            raise invalid_argument(f"A {action} operation is required.")
        body: dict[str, Any] = {
            "operation": change,
            "expectedRegistryRevision": _checked(
                expected_registry_revision, "expected_registry_revision", _REVISION
            ),
        }
        if reviewed_manifest_digest is not None:
            body["reviewedManifestDigest"] = _checked(
                reviewed_manifest_digest, "reviewed_manifest_digest", _DIGEST
            )
        return self._core.write(
            "POST",
            _releases_path,
            body,
            write_headers(idempotency_key),
            parse=_of(ProjectRelease),
            limit=_RELEASE_LIMIT,
        )

    def download_plugin(
        self, release_id: str, target: PluginTarget, if_none_match: str | None
    ) -> Op[PluginDownload]:
        self._core.require_access_token()
        if target not in ("openai", "claude"):
            raise invalid_argument("target is invalid.")
        root = yield from self._core.root()
        status, etag, data, headers = yield from _download(
            f"{_release_path(root, release_id)}/plugin",
            if_none_match,
            ("content-disposition",),
            query={"target": target},
            allow_missing_etag_on_304=True,
        )
        name = _PLUGIN_NAME.fullmatch(headers.get("content-disposition", ""))
        return PluginDownload(status, etag, data, name[1] if name else None)


class _SettingsOps:
    def __init__(self, core: Core) -> None:
        self._core = core

    def get(self) -> Op[ProjectSettings]:
        self._core.require_access_token()
        return self._core.get(_settings_path, {}, _of(ProjectSettings))

    def update(
        self,
        auto_accept_workflows: bool,
        auto_publish_skills: bool,
        expected_version: int,
        idempotency_key: str,
    ) -> Op[ProjectSettings]:
        self._core.require_access_token()
        if (
            type(auto_accept_workflows) is not bool
            or type(auto_publish_skills) is not bool
        ):
            raise invalid_argument("Both automation settings must be booleans.")
        return self._core.write(
            "PUT",
            _settings_path,
            {
                "autoAcceptWorkflows": auto_accept_workflows,
                "autoPublishSkills": auto_publish_skills,
            },
            write_headers(
                idempotency_key,
                expected_version=_version(expected_version, "expected_version"),
            ),
            parse=_of(ProjectSettings),
        )


def _active(data: Any) -> Destination:
    found = _of(Destination)(data)
    if found.mode not in ("pin", "follow") or not isinstance(
        found.release, ProjectRelease
    ):
        raise _invalid()
    return found


def _revoked(data: Any) -> RevokedDestination:
    found = _of(RevokedDestination)(data)
    if found.mode != "revoked" or found.release is not None:
        raise _invalid()
    return found


class _DestinationOps:
    def __init__(self, core: Core) -> None:
        self._core = core

    def get(self, agent_id: str, destination_id: str) -> Op[Destination]:
        self._core.require_access_token()
        return self._core.get(
            _destination_path(agent_id, destination_id), {}, _active, _RELEASE_LIMIT
        )

    def get_config(self, agent_id: str, destination_id: str) -> Op[DestinationConfig]:
        self._core.require_access_token()
        path = _destination_path(agent_id, destination_id)
        return self._core.get(
            lambda root: f"{path(root)}/config", {}, _of(DestinationConfig)
        )

    def list_history(
        self, agent_id: str, destination_id: str, limit: int | None
    ) -> Loader[DestinationConfig]:
        self._core.require_access_token()
        path = _destination_path(agent_id, destination_id)
        return self._core.lister(
            lambda root: f"{path(root)}/history",
            lambda _first: {},
            lambda data: _parse_page(data, _of(DestinationConfig)),
            limit,
        )

    def set(
        self,
        agent_id: str,
        destination_id: str,
        release_id: str,
        mode: DestinationMode,
        target_kind: DestinationTargetKind,
        expected_version: int,
        idempotency_key: str,
        parse: Callable[[Any], T],
    ) -> Op[T]:
        self._core.require_access_token()
        if target_kind not in ("runtime", "external"):
            raise invalid_argument("target_kind is invalid.")
        return self._core.write(
            "PUT",
            _destination_path(agent_id, destination_id),
            {
                "releaseId": _checked(release_id, "release_id", _RELEASE_ID),
                "mode": mode,
                "targetKind": target_kind,
            },
            write_headers(
                idempotency_key,
                expected_version=_version(expected_version, "expected_version"),
            ),
            parse=parse,
            limit=_RELEASE_LIMIT,
        )

    def download_bundle(
        self, agent_id: str, destination_id: str, if_none_match: str | None
    ) -> Op[SkillBundleDownload]:
        self._core.require_access_token()
        path = _destination_path(agent_id, destination_id)
        root = yield from self._core.root()
        return (
            yield from _bundle(
                f"{path(root)}/bundle", if_none_match, "x-learning-registry-revision"
            )
        )


class Runtime(_Sync):
    def __init__(self, transport: SyncTransport, _core: Core) -> None:
        super().__init__(transport)

    def download_skill_bundle(
        self, destination_id: str, *, if_none_match: str | None = None
    ) -> SkillBundleDownload:
        """Use the configured runtime destination ID, which can differ from its owner."""
        return self._call(_runtime_bundle(destination_id, if_none_match))


class AsyncRuntime(_Async):
    def __init__(self, transport: AsyncTransport, _core: Core) -> None:
        super().__init__(transport)

    async def download_skill_bundle(
        self, destination_id: str, *, if_none_match: str | None = None
    ) -> SkillBundleDownload:
        return await self._call(_runtime_bundle(destination_id, if_none_match))


class Releases(_Sync):
    def __init__(self, transport: SyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = _ReleaseOps(core)

    def list(
        self, *, limit: int | None = None, cursor: str | None = None
    ) -> Page[ProjectReleaseSummary]:
        return self._page(self._ops.list(limit), cursor)

    def get(self, release_id: str) -> ProjectRelease:
        return self._call(self._ops.get(release_id))

    def head(self) -> ProjectReleaseHead:
        return self._call(self._ops.head())

    def preview(self, operation: ReleaseOperation) -> ProjectReleasePreview:
        return self._call(self._ops.preview(operation))

    def publish(
        self,
        operation: PublishOperation,
        *,
        expected_registry_revision: str,
        idempotency_key: str,
        reviewed_manifest_digest: str | None = None,
    ) -> ProjectRelease:
        return self._call(
            self._ops.save(
                operation,
                "publish",
                expected_registry_revision,
                idempotency_key,
                reviewed_manifest_digest,
            )
        )

    def rollback(
        self,
        operation: RollbackOperation,
        *,
        expected_registry_revision: str,
        idempotency_key: str,
        reviewed_manifest_digest: str | None = None,
    ) -> ProjectRelease:
        return self._call(
            self._ops.save(
                operation,
                "rollback",
                expected_registry_revision,
                idempotency_key,
                reviewed_manifest_digest,
            )
        )

    def download_plugin(
        self, release_id: str, target: PluginTarget, *, if_none_match: str | None = None
    ) -> PluginDownload:
        return self._call(self._ops.download_plugin(release_id, target, if_none_match))


class AsyncReleases(_Async):
    def __init__(self, transport: AsyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = _ReleaseOps(core)

    def list(
        self, *, limit: int | None = None, cursor: str | None = None
    ) -> AsyncPageRequest[ProjectReleaseSummary]:
        return self._page(self._ops.list(limit), cursor)

    async def get(self, release_id: str) -> ProjectRelease:
        return await self._call(self._ops.get(release_id))

    async def head(self) -> ProjectReleaseHead:
        return await self._call(self._ops.head())

    async def preview(self, operation: ReleaseOperation) -> ProjectReleasePreview:
        return await self._call(self._ops.preview(operation))

    async def publish(
        self,
        operation: PublishOperation,
        *,
        expected_registry_revision: str,
        idempotency_key: str,
        reviewed_manifest_digest: str | None = None,
    ) -> ProjectRelease:
        return await self._call(
            self._ops.save(
                operation,
                "publish",
                expected_registry_revision,
                idempotency_key,
                reviewed_manifest_digest,
            )
        )

    async def rollback(
        self,
        operation: RollbackOperation,
        *,
        expected_registry_revision: str,
        idempotency_key: str,
        reviewed_manifest_digest: str | None = None,
    ) -> ProjectRelease:
        return await self._call(
            self._ops.save(
                operation,
                "rollback",
                expected_registry_revision,
                idempotency_key,
                reviewed_manifest_digest,
            )
        )

    async def download_plugin(
        self, release_id: str, target: PluginTarget, *, if_none_match: str | None = None
    ) -> PluginDownload:
        return await self._call(
            self._ops.download_plugin(release_id, target, if_none_match)
        )


class Settings(_Sync):
    def __init__(self, transport: SyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = _SettingsOps(core)

    def get(self) -> ProjectSettings:
        return self._call(self._ops.get())

    def update(
        self,
        *,
        auto_accept_workflows: bool,
        auto_publish_skills: bool,
        expected_version: int,
        idempotency_key: str,
    ) -> ProjectSettings:
        return self._call(
            self._ops.update(
                auto_accept_workflows,
                auto_publish_skills,
                expected_version,
                idempotency_key,
            )
        )


class AsyncSettings(_Async):
    def __init__(self, transport: AsyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = _SettingsOps(core)

    async def get(self) -> ProjectSettings:
        return await self._call(self._ops.get())

    async def update(
        self,
        *,
        auto_accept_workflows: bool,
        auto_publish_skills: bool,
        expected_version: int,
        idempotency_key: str,
    ) -> ProjectSettings:
        return await self._call(
            self._ops.update(
                auto_accept_workflows,
                auto_publish_skills,
                expected_version,
                idempotency_key,
            )
        )


class Destinations(_Sync):
    def __init__(self, transport: SyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = _DestinationOps(core)

    def get(self, agent_id: str, destination_id: str) -> Destination:
        return self._call(self._ops.get(agent_id, destination_id))

    def get_config(self, agent_id: str, destination_id: str) -> DestinationConfig:
        return self._call(self._ops.get_config(agent_id, destination_id))

    def list_history(
        self,
        agent_id: str,
        destination_id: str,
        *,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> Page[DestinationConfig]:
        return self._page(
            self._ops.list_history(agent_id, destination_id, limit), cursor
        )

    def follow(
        self,
        agent_id: str,
        destination_id: str,
        release_id: str,
        *,
        expected_version: int,
        idempotency_key: str,
        target_kind: DestinationTargetKind = "external",
    ) -> Destination:
        """Follow the Project head. Pass the observed head's release ID."""
        return self._call(
            self._ops.set(
                agent_id,
                destination_id,
                release_id,
                "follow",
                target_kind,
                expected_version,
                idempotency_key,
                _active,
            )
        )

    def pin(
        self,
        agent_id: str,
        destination_id: str,
        release_id: str,
        *,
        expected_version: int,
        idempotency_key: str,
        target_kind: DestinationTargetKind = "external",
    ) -> Destination:
        return self._call(
            self._ops.set(
                agent_id,
                destination_id,
                release_id,
                "pin",
                target_kind,
                expected_version,
                idempotency_key,
                _active,
            )
        )

    def revoke(
        self,
        agent_id: str,
        destination_id: str,
        release_id: str,
        *,
        expected_version: int,
        idempotency_key: str,
        target_kind: DestinationTargetKind = "external",
    ) -> RevokedDestination:
        """Pass the configured release ID and target kind from get_config."""
        return self._call(
            self._ops.set(
                agent_id,
                destination_id,
                release_id,
                "revoked",
                target_kind,
                expected_version,
                idempotency_key,
                _revoked,
            )
        )

    def download_bundle(
        self, agent_id: str, destination_id: str, *, if_none_match: str | None = None
    ) -> SkillBundleDownload:
        return self._call(
            self._ops.download_bundle(agent_id, destination_id, if_none_match)
        )


class AsyncDestinations(_Async):
    def __init__(self, transport: AsyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._ops = _DestinationOps(core)

    async def get(self, agent_id: str, destination_id: str) -> Destination:
        return await self._call(self._ops.get(agent_id, destination_id))

    async def get_config(self, agent_id: str, destination_id: str) -> DestinationConfig:
        return await self._call(self._ops.get_config(agent_id, destination_id))

    def list_history(
        self,
        agent_id: str,
        destination_id: str,
        *,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> AsyncPageRequest[DestinationConfig]:
        return self._page(
            self._ops.list_history(agent_id, destination_id, limit), cursor
        )

    async def follow(
        self,
        agent_id: str,
        destination_id: str,
        release_id: str,
        *,
        expected_version: int,
        idempotency_key: str,
        target_kind: DestinationTargetKind = "external",
    ) -> Destination:
        return await self._call(
            self._ops.set(
                agent_id,
                destination_id,
                release_id,
                "follow",
                target_kind,
                expected_version,
                idempotency_key,
                _active,
            )
        )

    async def pin(
        self,
        agent_id: str,
        destination_id: str,
        release_id: str,
        *,
        expected_version: int,
        idempotency_key: str,
        target_kind: DestinationTargetKind = "external",
    ) -> Destination:
        return await self._call(
            self._ops.set(
                agent_id,
                destination_id,
                release_id,
                "pin",
                target_kind,
                expected_version,
                idempotency_key,
                _active,
            )
        )

    async def revoke(
        self,
        agent_id: str,
        destination_id: str,
        release_id: str,
        *,
        expected_version: int,
        idempotency_key: str,
        target_kind: DestinationTargetKind = "external",
    ) -> RevokedDestination:
        return await self._call(
            self._ops.set(
                agent_id,
                destination_id,
                release_id,
                "revoked",
                target_kind,
                expected_version,
                idempotency_key,
                _revoked,
            )
        )

    async def download_bundle(
        self, agent_id: str, destination_id: str, *, if_none_match: str | None = None
    ) -> SkillBundleDownload:
        return await self._call(
            self._ops.download_bundle(agent_id, destination_id, if_none_match)
        )
