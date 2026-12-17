import type { ConditionalWriteOptions, WriteOptions } from "./types.js";

export interface DownloadOptions {
  /** An ETag from a previous download of this same resource. */
  ifNoneMatch?: string;
  signal?: AbortSignal;
}

/** A live authorization check precedes both of these responses. The SDK does not cache bytes. */
export type ZipDownload =
  | { status: "downloaded"; etag: string; bytes: Uint8Array }
  | { status: "not-modified"; etag: string };

export type SkillBundleDownload = ZipDownload & {
  releaseId: string;
  /** Keep registry revisions as strings. They can exceed JavaScript's safe integer range. */
  registryRevision: string;
};

export type PluginTarget = "openai" | "claude";
export type PluginDownload = ZipDownload & { fileName?: string };

export type PublishOperation =
  | { kind: "publish-project" }
  | { kind: "publish-skill"; workflowId: string; expectedVersion: number; filesDigest: string };

export type RollbackOperation =
  | { kind: "rollback-project"; releaseId: string }
  | { kind: "rollback-skill"; workflowId: string; releaseId: string };

export type ReleaseOperation = PublishOperation | RollbackOperation;

export interface ReleaseWriteOptions extends WriteOptions {
  /** The revision from the preview or release head. */
  expectedRegistryRevision: string;
  /** The digest from the reviewed preview. A changed manifest requires another review. */
  reviewedManifestDigest?: string;
}

export interface ProjectReleaseHead {
  releaseId: string | null;
  registryRevision: string;
}

interface ReleaseIdentity extends ProjectReleaseHead {
  releaseId: string;
  parentReleaseId: string | null;
  actorId: string;
  createdAt: string;
  manifestDigest: string;
}

export interface ProjectReleaseCheckpoint {
  workflowId: string;
  workflowName: string;
  version: number;
  filesDigest: string;
}

export interface ProjectRelease extends ReleaseIdentity {
  checkpoints: ProjectReleaseCheckpoint[];
}

export interface ProjectReleaseSummary extends ReleaseIdentity {
  checkpointCount: number;
}

export interface ReleasePreviewEntry {
  workflowId: string;
  workflowName: string;
  beforeVersion: number | null;
  afterVersion: number | null;
}

export interface ProjectReleasePreview {
  expectedRegistryRevision: string;
  manifestDigest: string;
  checkpointCount: number;
  workflowName?: string;
  counts: { added: number; updated: number; removed: number };
  entries: ReleasePreviewEntry[];
}

export interface ProjectSettingsChange {
  autoAcceptWorkflows: boolean;
  autoPublishSkills: boolean;
}

export interface ProjectSettings extends ProjectSettingsChange {
  version: number;
}

export type DestinationTargetKind = "external" | "runtime";
export type DestinationMode = "pin" | "follow" | "revoked";

export interface DestinationConfig {
  /** Zero before the destination has been configured. */
  version: number;
  mode: DestinationMode | null;
  targetKind: DestinationTargetKind | null;
  releaseId: string | null;
  modifiedAt?: string;
}

export interface Destination {
  version: number;
  mode: "pin" | "follow";
  targetKind: DestinationTargetKind;
  release: ProjectRelease;
}

export interface RevokedDestination {
  version: number;
  mode: "revoked";
  targetKind: DestinationTargetKind;
  release: null;
}

export interface DestinationWriteOptions extends ConditionalWriteOptions {
  /** Set to "runtime" for an agent that fetches its bundle using a Project key. */
  targetKind?: DestinationTargetKind;
}
