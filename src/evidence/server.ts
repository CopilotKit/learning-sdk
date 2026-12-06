import { createHash } from "node:crypto";
import { type ApiConfig, createApi, refusal } from "../api.js";
import { LearningError } from "../errors.js";

export type { Credential } from "../api.js";
export { LearningError, type LearningErrorCode } from "../errors.js";

export type EvidenceFormat = "ag-ui" | "atif" | "claude-code" | "codex" | "otlp";

/** One redacted UTF-8 file. The server owns every limit except the ones that protect the digest. */
export interface EvidenceBatch {
  sourceId: string;
  /** Stable for retries. Also sent as the Idempotency-Key. 1 to 128 visible ASCII characters. */
  batchId: string;
  trajectoryId: string;
  /** The verified end-user ID from your own session. */
  endUserId: string;
  format: EvidenceFormat;
  content: string;
  gaps?: string[];
}

export interface EvidenceReceipt {
  sourceId: string;
  batchId: string;
  trajectoryId: string;
  revisionId: string;
  /** The count of all events through this revision, across every accepted file. */
  eventCount: number;
  sha256: string;
}

export type SourceAccess = "granted" | "revoked";

export interface SourceHealth {
  sourceId: string;
  access: SourceAccess;
  lastSealedAt: string | null;
  lastStagedAt: string | null;
  pendingBatches: number;
  knownGaps: number;
  ownership: "self" | "project";
  contributorAccess: SourceAccess;
  operatorAccess: SourceAccess;
  canManage: boolean;
  actions: {
    withdrawConsent: boolean;
    grantConsent: boolean;
    disableOperator: boolean;
    enableOperator: boolean;
  };
  /** Collector counters, as decimal strings, on the otel:live source only. */
  otel?: Record<string, string>;
}

export interface EvidenceRevisionSummary {
  batchId: string;
  sourceId: string;
  trajectoryId: string;
  revisionId: string;
  eventCount: number;
  sha256: string;
  rangeStart: number;
  cutoff: string;
  gaps: string[];
  format: string;
  converterVersion: string;
}

export interface EvidenceRange extends EvidenceRevisionSummary {
  sequence: number;
}

export interface EvidenceManifest extends EvidenceRevisionSummary {
  ranges: Page<EvidenceRange>;
}

export interface EvidenceEvent {
  id: string;
  event: Record<string, unknown>;
}

export interface Page<T> {
  items: T[];
  /** Pass as `cursor` for the next page. Null at the end. An empty page is not the end. */
  nextCursor: string | null;
}

/** Names one sealed revision. Take all three from a receipt or a revision listing. */
export interface RevisionLocator {
  sourceId: string;
  trajectoryId: string;
  revisionId: string;
}

export interface PageOptions {
  cursor?: string;
  /** 1 to 100. */
  limit?: number;
  signal?: AbortSignal;
}

export type EvidenceClientConfig = ApiConfig & {
  /** Required: the REST paths name the organization. */
  organizationId: string;
  /** Required: the REST paths name the Project. A Project key is bound to one Project. */
  projectId: string;
};

const contentLimit = 1024 * 1024;
const encoder = new TextEncoder();
const invalidRequest = (detail: string) =>
  new LearningError("INVALID_REQUEST", { status: 400, detail });
const text = (value: unknown, name: string): string => {
  if (typeof value !== "string" || value.length === 0) throw invalidRequest(`${name} is required.`);
  return value;
};
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const invalidResponse = () => new LearningError("INVALID_RESPONSE", { status: 502 });

function page<T>(data: unknown, itemsOf: (data: Record<string, unknown>) => unknown): Page<T> {
  const items = record(data) ? itemsOf(data) : undefined;
  if (
    !record(data) ||
    !Array.isArray(items) ||
    !(data.nextCursor === null || typeof data.nextCursor === "string")
  )
    throw invalidResponse();
  return { items: items as T[], nextCursor: data.nextCursor };
}

/**
 * A client for the Project's evidence: submit, read, source access, consent and erasure.
 * Run it on a trusted server with a Project key, or give it a token provider to act as a signed-in
 * user. Methods throw LearningError.
 */
export function createEvidenceClient(config: EvidenceClientConfig) {
  const api = createApi(config);
  const bad = () => new LearningError("INVALID_CONFIG", { status: 500 });
  if (typeof config.organizationId !== "string" || config.organizationId.length === 0) throw bad();
  if (typeof config.projectId !== "string" || !/^[1-9]\d{0,9}$/u.test(config.projectId))
    throw bad();
  const evidence = `/api/v2/organizations/${encodeURIComponent(config.organizationId)}/projects/${encodeURIComponent(config.projectId)}/learning-evidence`;
  const sourcePath = (sourceId: string) =>
    `${evidence}/sources/${encodeURIComponent(text(sourceId, "sourceId"))}`;
  const revisionPath = (at: RevisionLocator) =>
    `${sourcePath(at.sourceId)}/trajectories/${encodeURIComponent(text(at.trajectoryId, "trajectoryId"))}/revisions/${encodeURIComponent(text(at.revisionId, "revisionId"))}`;
  const paging = (options: PageOptions = {}) => ({ cursor: options.cursor, limit: options.limit });

  async function read<T>(
    path: string,
    query: Record<string, string | number | undefined>,
    signal: AbortSignal | undefined,
    parse: (data: unknown) => T,
    limit = 1024 * 1024,
  ): Promise<T> {
    const reply = await api.send({ method: "GET", path, query, signal, limit });
    if (!reply.ok) throw refusal(reply);
    return parse(reply.data);
  }
  async function write(
    method: "PUT" | "DELETE",
    path: string,
    body: unknown,
    signal: AbortSignal | undefined,
  ) {
    // These set one fixed state, so a repeat is harmless and needs no Idempotency-Key.
    const reply = await api.send({
      method,
      path,
      signal,
      expect: "none",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!reply.ok) throw refusal(reply);
  }
  const setSourceAccess = async (
    sourceId: string,
    change: { access: SourceAccess; authority?: "contributor" | "operator" },
    signal?: AbortSignal,
  ) => write("PUT", sourcePath(sourceId), change, signal);

  return {
    /**
     * Submit a redacted file on an authorized source. When an error has `retryable: true`, retry
     * later with the same batch ID and bytes. A new batch ID can store the file twice.
     */
    async submit(input: EvidenceBatch, signal?: AbortSignal): Promise<EvidenceReceipt> {
      if (signal?.aborted)
        throw new LearningError("ABORTED", { status: 499, cause: signal.reason });
      const { sourceId, ...batch } = input;
      if (
        !/^[\x21-\x7e]{1,128}$/u.test(String(batch.batchId)) ||
        typeof batch.content !== "string" ||
        batch.content.length === 0 ||
        // A lone surrogate would change under UTF-8, so the receipt digest could never match.
        /[\ud800-\udfff]/u.test(batch.content.replace(/[\ud800-\udbff][\udc00-\udfff]/gu, ""))
      )
        throw invalidRequest("batchId or content is invalid.");
      for (const name of ["trajectoryId", "endUserId", "format"] as const) text(batch[name], name);
      const json = JSON.stringify(batch);
      const contentBytes = encoder.encode(batch.content);
      if (contentBytes.length > contentLimit || encoder.encode(json).length > 3 * contentLimit)
        throw invalidRequest("content is over 1 MiB.");
      const reply = await api.send({
        method: "POST",
        path: `${sourcePath(sourceId)}/batches`,
        headers: { "idempotency-key": batch.batchId },
        body: json,
        signal,
        cutOff: "RECEIPT_UNCONFIRMED",
      });
      if (!reply.ok) throw refusal(reply);
      const receipt = reply.data;
      if (
        !record(receipt) ||
        receipt.batchId !== batch.batchId ||
        receipt.sourceId !== sourceId ||
        receipt.trajectoryId !== batch.trajectoryId ||
        typeof receipt.revisionId !== "string" ||
        receipt.revisionId.length === 0 ||
        !Number.isSafeInteger(receipt.eventCount) ||
        (receipt.eventCount as number) < 1 ||
        receipt.sha256 !== createHash("sha256").update(contentBytes).digest("hex")
      )
        throw new LearningError("INVALID_RECEIPT", { status: 502 });
      const { revisionId, eventCount, sha256 } = receipt as Pick<
        EvidenceReceipt,
        "revisionId" | "eventCount" | "sha256"
      >;
      return {
        sourceId,
        batchId: batch.batchId,
        trajectoryId: batch.trajectoryId,
        revisionId,
        eventCount,
        sha256,
      };
    },

    /** Grant or revoke access to a source. A contributor controls consent for its own data. */
    setSourceAccess,
    /** Record the contributor's consent to use the source's evidence. */
    grantConsent: async (sourceId: string, signal?: AbortSignal) =>
      setSourceAccess(sourceId, { access: "granted", authority: "contributor" }, signal),
    /** Withdraw the contributor's consent. It applies to later evidence and derived reads. */
    withdrawConsent: async (sourceId: string, signal?: AbortSignal) =>
      setSourceAccess(sourceId, { access: "revoked", authority: "contributor" }, signal),

    listSources: async (options?: PageOptions): Promise<Page<SourceHealth>> =>
      read(`${evidence}/sources`, paging(options), options?.signal, (data) =>
        page(data, (d) => d.items),
      ),
    readSourceHealth: async (sourceId: string, signal?: AbortSignal): Promise<SourceHealth> =>
      read(`${sourcePath(sourceId)}/health`, {}, signal, (data) => {
        if (!record(data) || typeof data.sourceId !== "string") throw invalidResponse();
        return data as unknown as SourceHealth;
      }),
    listRevisions: async (
      options: PageOptions & { trajectoryId?: string; threadId?: string } = {},
    ): Promise<Page<EvidenceRevisionSummary>> =>
      read(
        `${evidence}/revisions`,
        { ...paging(options), trajectoryId: options.trajectoryId, threadId: options.threadId },
        options.signal,
        (data) => page(data, (d) => d.items),
      ),
    /** The manifest lists its producing ranges one page at a time. */
    readRevision: async (at: RevisionLocator, options?: PageOptions): Promise<EvidenceManifest> =>
      read(revisionPath(at), paging(options), options?.signal, (data) => {
        if (!record(data) || typeof data.revisionId !== "string") throw invalidResponse();
        return {
          ...(data as unknown as EvidenceManifest),
          ranges: page<EvidenceRange>(data.ranges, (d) => d.items),
        };
      }),
    readEvents: async (at: RevisionLocator, options?: PageOptions): Promise<Page<EvidenceEvent>> =>
      read(
        `${revisionPath(at)}/events`,
        paging(options),
        options?.signal,
        (data) => page(data, (d) => d.items),
        16 * 1024 * 1024,
      ),
    /** Resolve one event by its native ID. */
    readEvent: async (
      at: RevisionLocator,
      eventId: string,
      signal?: AbortSignal,
    ): Promise<EvidenceEvent & { offset: number }> =>
      read(
        `${revisionPath(at)}/event`,
        { eventId: text(eventId, "eventId") },
        signal,
        (data) => {
          if (!record(data) || typeof data.id !== "string" || !record(data.event))
            throw invalidResponse();
          return data as unknown as EvidenceEvent & { offset: number };
        },
        16 * 1024 * 1024,
      ),

    /**
     * Erase an end user from Learning. With a Project key, this covers the evidence that the
     * Project's sources submitted for that user, so the credential that uploaded the data can
     * honor the user's deletion request. A repeat request keeps the first erasure time.
     */
    eraseSubject: async (endUserId: string, signal?: AbortSignal) =>
      write(
        "DELETE",
        `${evidence}/subjects/${encodeURIComponent(text(endUserId, "endUserId"))}`,
        undefined,
        signal,
      ),
  };
}

export type EvidenceClient = ReturnType<typeof createEvidenceClient>;
