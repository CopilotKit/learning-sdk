import type { PageOptions } from "@learning-sdk/core";
import { invalidResponse, refusal } from "@learning-sdk/core/internal";
import { account, type Context, write } from "./context.js";
import type {
  Destination,
  DestinationConfig,
  DestinationMode,
  DestinationWriteOptions,
  DownloadOptions,
  PluginDownload,
  PluginTarget,
  ProjectRelease,
  ProjectReleaseCheckpoint,
  ProjectReleaseHead,
  ProjectReleasePreview,
  ProjectReleaseSummary,
  ProjectSettings,
  ProjectSettingsChange,
  PublishOperation,
  ReleaseOperation,
  ReleaseWriteOptions,
  RevokedDestination,
  RollbackOperation,
  SkillBundleDownload,
  ZipDownload,
} from "./delivery-types.js";
import type { ConditionalWriteOptions } from "./types.js";
import { invalidArgument, items, object } from "./validate.js";

const RELEASE_LIMIT = 8 * 1024 * 1024;
const ZIP_LIMIT = 32 * 1024 * 1024;
const MAX_VERSION = 2147483646;

const productId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/u;
const releaseIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const revision = /^(?:0|[1-9][0-9]{0,18})$/u;
const digest = /^[a-f0-9]{64}$/u;
const strongEtag = /^"[\x21\x23-\x7e]{1,256}"$/u;

const matches = (value: unknown, pattern: RegExp): value is string =>
  typeof value === "string" && pattern.test(value);

function id(value: string, name: string, pattern: RegExp = productId) {
  if (!matches(value, pattern)) throw invalidArgument(`${name} is invalid.`);
  return encodeURIComponent(value);
}

function version(value: number, name: string, minimum = 0) {
  if (!Number.isInteger(value) || value < minimum || value > MAX_VERSION)
    throw invalidArgument(`${name} is invalid.`);
  return value;
}

function operationInput(operation: ReleaseOperation): ReleaseOperation {
  switch (operation?.kind) {
    case "publish-project":
      return { kind: operation.kind };
    case "publish-skill":
      if (!matches(operation.workflowId, productId) || !matches(operation.filesDigest, digest))
        throw invalidArgument("workflowId or filesDigest is invalid.");
      version(operation.expectedVersion, "expectedVersion", 1);
      return {
        kind: operation.kind,
        workflowId: operation.workflowId,
        expectedVersion: operation.expectedVersion,
        filesDigest: operation.filesDigest,
      };
    case "rollback-project":
    case "rollback-skill":
      if (!matches(operation.releaseId, releaseIdPattern))
        throw invalidArgument("releaseId is invalid.");
      if (operation.kind === "rollback-project")
        return { kind: operation.kind, releaseId: operation.releaseId };
      if (!matches(operation.workflowId, productId))
        throw invalidArgument("workflowId is invalid.");
      return {
        kind: operation.kind,
        workflowId: operation.workflowId,
        releaseId: operation.releaseId,
      };
    default:
      throw invalidArgument("The release operation is invalid.");
  }
}

const headFields = ["releaseId", "registryRevision"];
const releaseFields = [...headFields, "parentReleaseId", "actorId", "createdAt", "manifestDigest"];
const parseHead = object<ProjectReleaseHead>(...headFields);
const parseCheckpoint = object<ProjectReleaseCheckpoint>(
  "workflowId",
  "workflowName",
  "version",
  "filesDigest",
);
const releaseObject = object<ProjectRelease>(...releaseFields, "checkpoints");
function parseRelease(data: unknown): ProjectRelease {
  const release = releaseObject(data);
  if (!Array.isArray(release.checkpoints)) throw invalidResponse();
  return { ...release, checkpoints: release.checkpoints.map(parseCheckpoint) };
}
const parseReleasePage = items(object<ProjectReleaseSummary>(...releaseFields, "checkpointCount"));
const parsePreview = object<ProjectReleasePreview>(
  "expectedRegistryRevision",
  "manifestDigest",
  "checkpointCount",
  "counts",
  "entries",
);

const parseSettings = object<ProjectSettings>(
  "version",
  "autoAcceptWorkflows",
  "autoPublishSkills",
);

const destinationFields = ["version", "targetKind", "mode"];
const configFields = [...destinationFields, "releaseId"];
const parseConfig = object<DestinationConfig>(...configFields);
const parseHistory = items(parseConfig);
const destinationObject = object<Destination | RevokedDestination>(...destinationFields, "release");
function parseDestination(data: unknown): Destination {
  const found = destinationObject(data);
  if (found.mode !== "follow" && found.mode !== "pin") throw invalidResponse();
  return { ...found, release: parseRelease(found.release) };
}
function parseRevoked(data: unknown): RevokedDestination {
  const found = destinationObject(data);
  if (found.mode !== "revoked" || found.release !== null) throw invalidResponse();
  return found;
}

async function download(
  context: Context,
  path: string,
  options: DownloadOptions,
  otherHeaders: string[],
  query?: Record<string, string>,
  optionalEtagOnNotModified = false,
) {
  const { ifNoneMatch, signal } = options;
  if (ifNoneMatch !== undefined && !matches(ifNoneMatch, strongEtag))
    throw invalidArgument("ifNoneMatch must be a strong ETag.");
  const reply = await context.http.send({
    method: "GET",
    path,
    ...(query && { query }),
    ...(ifNoneMatch !== undefined && { headers: { "if-none-match": ifNoneMatch } }),
    expect: "bytes",
    mediaTypes: ["application/zip"],
    allowNotModified: true,
    responseHeaders: ["etag", ...otherHeaders],
    limit: ZIP_LIMIT,
    signal,
  });
  if (!reply.ok && reply.status !== 304) throw refusal(reply);
  const headers = reply.headers ?? {};
  const etag =
    reply.status === 304 && optionalEtagOnNotModified && headers.etag === undefined
      ? ifNoneMatch
      : headers.etag;
  if (!matches(etag, strongEtag)) throw invalidResponse("The ZIP ETag is missing or invalid.");
  let zip: ZipDownload;
  if (reply.status === 304) {
    if (etag !== ifNoneMatch) throw invalidResponse("The ZIP reply did not match the request.");
    zip = { status: "not-modified", etag };
  } else {
    const bytes = reply.data;
    // All three server archives contain at least a manifest, starting with a ZIP local header.
    if (
      !(bytes instanceof Uint8Array) ||
      bytes.length < 30 ||
      bytes[0] !== 0x50 ||
      bytes[1] !== 0x4b ||
      bytes[2] !== 0x03 ||
      bytes[3] !== 0x04
    )
      throw invalidResponse("The reply is not a ZIP archive.");
    zip = { status: "downloaded", etag, bytes };
  }
  return { zip, headers };
}

async function downloadBundle(
  context: Context,
  path: string,
  options: DownloadOptions,
  revisionHeader: "x-copilotkit-skills-revision" | "x-learning-registry-revision",
): Promise<SkillBundleDownload> {
  const { zip, headers } = await download(context, path, options, [
    revisionHeader,
    "x-learning-release-id",
  ]);
  const registryRevision = headers[revisionHeader];
  const releaseId = headers["x-learning-release-id"];
  if (!matches(registryRevision, revision) || !matches(releaseId, releaseIdPattern))
    throw invalidResponse("The Skill bundle identity is missing or invalid.");
  return { ...zip, registryRevision, releaseId };
}

export const runtimeResource = (context: Context) => ({
  /** Use the configured runtime destination ID, which can differ from its owner. */
  downloadSkillBundle(
    destinationId: string,
    options: DownloadOptions = {},
  ): Promise<SkillBundleDownload> {
    return downloadBundle(
      context,
      `/api/v2/runtime/agents/${id(destinationId, "destinationId")}/skill-bundle`,
      options,
      "x-copilotkit-skills-revision",
    );
  },
});

const releasesPath = (root: string) => `${root}/learning/releases`;
const releasePath = (root: string, releaseId: string) =>
  `${releasesPath(root)}/${id(releaseId, "releaseId", releaseIdPattern)}`;

export function releasesResource(context: Context) {
  function save(
    operation: ReleaseOperation,
    options: ReleaseWriteOptions,
  ): Promise<ProjectRelease> {
    if (!matches(options?.expectedRegistryRevision, revision))
      throw invalidArgument("expectedRegistryRevision is invalid.");
    if (
      options.reviewedManifestDigest !== undefined &&
      !matches(options.reviewedManifestDigest, digest)
    )
      throw invalidArgument("reviewedManifestDigest is invalid.");
    return write(
      context,
      "POST",
      releasesPath,
      {
        operation: operationInput(operation),
        expectedRegistryRevision: options.expectedRegistryRevision,
        reviewedManifestDigest: options.reviewedManifestDigest,
      },
      { idempotencyKey: options.idempotencyKey, signal: options.signal },
      parseRelease,
      { response: RELEASE_LIMIT },
    );
  }
  return {
    list(options: PageOptions = {}) {
      return account(context).list(releasesPath, options, () => ({}), parseReleasePage);
    },
    get(releaseId: string, options: { signal?: AbortSignal } = {}) {
      return account(context).get(
        (root) => releasePath(root, releaseId),
        {},
        options.signal,
        parseRelease,
        RELEASE_LIMIT,
      );
    },
    head(options: { signal?: AbortSignal } = {}) {
      return account(context).get(
        (root) => `${root}/learning/release-head`,
        {},
        options.signal,
        parseHead,
      );
    },
    preview(operation: ReleaseOperation, options: { signal?: AbortSignal } = {}) {
      return account(context).get(
        (root) => `${root}/learning/release-preview`,
        { ...operationInput(operation) },
        options.signal,
        parsePreview,
      );
    },
    publish(operation: PublishOperation, options: ReleaseWriteOptions) {
      if (operation?.kind !== "publish-project" && operation?.kind !== "publish-skill")
        throw invalidArgument("A publish operation is required.");
      return save(operation, options);
    },
    rollback(operation: RollbackOperation, options: ReleaseWriteOptions) {
      if (operation?.kind !== "rollback-project" && operation?.kind !== "rollback-skill")
        throw invalidArgument("A rollback operation is required.");
      return save(operation, options);
    },
    async downloadPlugin(
      releaseId: string,
      target: PluginTarget,
      options: DownloadOptions = {},
    ): Promise<PluginDownload> {
      if (target !== "openai" && target !== "claude") throw invalidArgument("target is invalid.");
      const root = await account(context).root();
      const { zip, headers } = await download(
        context,
        `${releasePath(root, releaseId)}/plugin`,
        options,
        ["content-disposition"],
        { target },
        true,
      );
      const fileName = /^attachment; filename="([a-z0-9-]+\.zip)"$/u.exec(
        headers["content-disposition"] ?? "",
      )?.[1];
      return { ...zip, ...(fileName && { fileName }) };
    },
  };
}

const settingsPath = (root: string) => `${root}/learning/project-settings`;

export const settingsResource = (context: Context) => ({
  get(options: { signal?: AbortSignal } = {}) {
    return account(context).get(settingsPath, {}, options.signal, parseSettings);
  },
  update(values: ProjectSettingsChange, options: ConditionalWriteOptions) {
    if (
      typeof values?.autoAcceptWorkflows !== "boolean" ||
      typeof values.autoPublishSkills !== "boolean"
    )
      throw invalidArgument("Both automation settings must be booleans.");
    version(options?.expectedVersion, "expectedVersion");
    return write(
      context,
      "PUT",
      settingsPath,
      {
        autoAcceptWorkflows: values.autoAcceptWorkflows,
        autoPublishSkills: values.autoPublishSkills,
      },
      options,
      parseSettings,
    );
  },
});

const destinationPath = (agentId: string, destinationId: string) => (root: string) =>
  `${root}/learning/agents/${id(agentId, "agentId")}/destinations/${id(destinationId, "destinationId")}`;

export function destinationsResource(context: Context) {
  function set<T>(
    agentId: string,
    destinationId: string,
    releaseId: string,
    mode: DestinationMode,
    options: DestinationWriteOptions,
    parse: (data: unknown) => T,
  ): Promise<T> {
    if (!matches(releaseId, releaseIdPattern)) throw invalidArgument("releaseId is invalid.");
    version(options?.expectedVersion, "expectedVersion");
    const targetKind = options.targetKind ?? "external";
    if (targetKind !== "external" && targetKind !== "runtime")
      throw invalidArgument("targetKind is invalid.");
    return write(
      context,
      "PUT",
      destinationPath(agentId, destinationId),
      { releaseId, mode, targetKind },
      options,
      parse,
      { response: RELEASE_LIMIT },
    );
  }
  return {
    get(agentId: string, destinationId: string, options: { signal?: AbortSignal } = {}) {
      return account(context).get(
        destinationPath(agentId, destinationId),
        {},
        options.signal,
        parseDestination,
        RELEASE_LIMIT,
      );
    },
    getConfig(agentId: string, destinationId: string, options: { signal?: AbortSignal } = {}) {
      const path = destinationPath(agentId, destinationId);
      return account(context).get(
        (root) => `${path(root)}/config`,
        {},
        options.signal,
        parseConfig,
      );
    },
    listHistory(agentId: string, destinationId: string, options: PageOptions = {}) {
      const path = destinationPath(agentId, destinationId);
      return account(context).list(
        (root) => `${path(root)}/history`,
        options,
        () => ({}),
        parseHistory,
      );
    },
    /** Follow the release head. Pass its current releaseId so a changed head is detected. */
    follow(
      agentId: string,
      destinationId: string,
      releaseId: string,
      options: DestinationWriteOptions,
    ) {
      return set(agentId, destinationId, releaseId, "follow", options, parseDestination);
    },
    pin(
      agentId: string,
      destinationId: string,
      releaseId: string,
      options: DestinationWriteOptions,
    ) {
      return set(agentId, destinationId, releaseId, "pin", options, parseDestination);
    },
    /** Pass the configured releaseId and targetKind from getConfig. */
    revoke(
      agentId: string,
      destinationId: string,
      releaseId: string,
      options: DestinationWriteOptions,
    ) {
      return set(agentId, destinationId, releaseId, "revoked", options, parseRevoked);
    },
    async downloadBundle(agentId: string, destinationId: string, options: DownloadOptions = {}) {
      const root = await account(context).root();
      return downloadBundle(
        context,
        `${destinationPath(agentId, destinationId)(root)}/bundle`,
        options,
        "x-learning-registry-revision",
      );
    },
  };
}
