"""Project Skill releases, publication settings, and archived downloads."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal, TypedDict

DownloadStatus = Literal["downloaded", "not-modified"]
PluginTarget = Literal["openai", "claude"]
DestinationTargetKind = Literal["external", "runtime"]
DestinationMode = Literal["pin", "follow", "revoked"]


@dataclass(frozen=True)
class ZipDownload:
    status: DownloadStatus
    etag: str
    bytes: bytes | None
    """ZIP bytes on download. None means an authorized conditional request returned 304."""


@dataclass(frozen=True)
class SkillBundleDownload(ZipDownload):
    release_id: str
    registry_revision: str


@dataclass(frozen=True)
class PluginDownload(ZipDownload):
    file_name: str | None = None


class PublishProject(TypedDict):
    kind: Literal["publish-project"]


class PublishSkill(TypedDict):
    kind: Literal["publish-skill"]
    workflow_id: str
    expected_version: int
    files_digest: str


class RollbackProject(TypedDict):
    kind: Literal["rollback-project"]
    release_id: str


class RollbackSkill(TypedDict):
    kind: Literal["rollback-skill"]
    workflow_id: str
    release_id: str


PublishOperation = PublishProject | PublishSkill
RollbackOperation = RollbackProject | RollbackSkill
ReleaseOperation = PublishOperation | RollbackOperation


@dataclass(frozen=True)
class ProjectReleaseHead:
    release_id: str | None
    registry_revision: str


@dataclass(frozen=True)
class _ReleaseIdentity:
    release_id: str
    parent_release_id: str | None
    registry_revision: str
    actor_id: str
    created_at: str
    manifest_digest: str


@dataclass(frozen=True)
class ProjectReleaseCheckpoint:
    workflow_id: str
    workflow_name: str
    version: int
    files_digest: str


@dataclass(frozen=True)
class ProjectRelease(_ReleaseIdentity):
    checkpoints: list[ProjectReleaseCheckpoint]


@dataclass(frozen=True)
class ProjectReleaseSummary(_ReleaseIdentity):
    checkpoint_count: int


@dataclass(frozen=True)
class ReleasePreviewEntry:
    workflow_id: str
    workflow_name: str
    before_version: int | None
    after_version: int | None


@dataclass(frozen=True)
class ReleasePreviewCounts:
    added: int
    updated: int
    removed: int


@dataclass(frozen=True)
class ProjectReleasePreview:
    expected_registry_revision: str
    manifest_digest: str
    checkpoint_count: int
    counts: ReleasePreviewCounts
    entries: list[ReleasePreviewEntry]
    workflow_name: str | None = None


@dataclass(frozen=True)
class ProjectSettings:
    version: int
    auto_accept_workflows: bool
    auto_publish_skills: bool


@dataclass(frozen=True)
class DestinationConfig:
    """The configured binding. Version zero means it has not been configured."""

    version: int
    mode: DestinationMode | None
    target_kind: DestinationTargetKind | None
    release_id: str | None
    modified_at: str | None = None


@dataclass(frozen=True)
class Destination:
    version: int
    mode: Literal["pin", "follow"]
    target_kind: DestinationTargetKind
    release: ProjectRelease


@dataclass(frozen=True)
class RevokedDestination:
    version: int
    mode: Literal["revoked"]
    target_kind: DestinationTargetKind
    release: None
