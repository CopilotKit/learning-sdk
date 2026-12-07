import { createHash } from "node:crypto";
import { refusal } from "../api.js";
import { LearningError } from "../errors.js";
import { invalidResponse, type Page, type PageOptions, parsePage, record } from "../page.js";
import { createProject, invalidRequest, type ProjectConfig, segment, text } from "../project.js";

export type { Credential } from "../api.js";
export { LearningError, type LearningErrorCode } from "../errors.js";
export { type Page, type PageOptions, paginate } from "../page.js";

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

/**
 * A sealed revision. `items` holds one page of the producing ranges (`ranges` on the wire) and
 * `nextCursor` pages through them. The summary fields describe the whole revision.
 */
export interface EvidenceManifest extends EvidenceRevisionSummary, Page<EvidenceRange> {
  /** With `include: "metadata"`: the producing agent of an `atif` upload, null for other formats. */
  metadata?: {
    agent: { name: string; version: string; extra: Record<string, unknown> | null };
  } | null;
}

export interface EvidenceEvent {
  id: string;
  event: Record<string, unknown>;
}

/** Names one sealed revision. Take all three from a receipt or a revision listing. */
export interface RevisionLocator {
  sourceId: string;
  trajectoryId: string;
  revisionId: string;
}

export type EvidenceClientConfig = ProjectConfig;

const contentLimit = 1024 * 1024;
const encoder = new TextEncoder();
/**
 * A client for the Project's evidence: submit, read, source access, consent and erasure.
 * Run it on a trusted server with a Project key, or give it a token provider to act as a signed-in
 * user. Methods throw LearningError.
 */
export function createEvidenceClient(config: EvidenceClientConfig) {
  const { api, root, read } = createProject(config);
  const evidence = `${root}/learning/evidence`;
  const sourcePath = (sourceId: string) => `${evidence}/sources/${segment(sourceId, "sourceId")}`;
  const revisionPath = (at: RevisionLocator) =>
    `${sourcePath(at.sourceId)}/trajectories/${segment(at.trajectoryId, "trajectoryId")}/revisions/${segment(at.revisionId, "revisionId")}`;
  const paging = (options: PageOptions = {}) => ({ cursor: options.cursor, limit: options.limit });

  async function write(
    method: "PUT" | "DELETE",
    path: string,
    body: unknown,
    signal: AbortSignal | undefined,
    headers?: Record<string, string>,
  ) {
    const reply = await api.send({
      method,
      path,
      signal,
      ...(headers === undefined ? {} : { headers }),
      expect: "none",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!reply.ok) throw refusal(reply);
  }
  const setSourceAccess = async (
    sourceId: string,
    change: { access: SourceAccess; authority?: "contributor" | "operator" },
    signal?: AbortSignal,
  ) =>
    // setSourceAccess sets one fixed state, so a repeat is harmless: the server takes no
    // Idempotency-Key or If-Match on it by reviewed exception.
    write("PUT", sourcePath(sourceId), change, signal);

  return {
    /**
     * Submit a redacted file on an authorized source. When an error has `retryable: true`, retry
     * later with the same batch ID and bytes. A new batch ID can store the file twice.
     */
    async submit(input: EvidenceBatch, signal?: AbortSignal): Promise<EvidenceReceipt> {
      if (signal?.aborted)
        throw new LearningError("ABORTED", { status: 499, cause: signal.reason });
      // The batch ID is the Idempotency-Key header, not a body field.
      const { sourceId, batchId, ...batch } = input;
      if (
        !/^[\x21-\x7e]{1,128}$/u.test(String(batchId)) ||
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
        headers: { "idempotency-key": batchId },
        body: json,
        signal,
        cutOff: "RECEIPT_UNCONFIRMED",
      });
      if (!reply.ok) throw refusal(reply);
      const receipt = reply.data;
      if (
        !record(receipt) ||
        receipt.batchId !== batchId ||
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
        batchId,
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
      read(`${evidence}/sources`, paging(options), options?.signal, (data) => parsePage(data)),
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
        (data) => parsePage(data),
      ),
    /**
     * The manifest lists its producing ranges one page at a time. `include: "metadata"` adds the
     * producing agent of an `atif` upload.
     */
    readRevision: async (
      at: RevisionLocator,
      options?: PageOptions & { include?: "metadata" },
    ): Promise<EvidenceManifest> =>
      read(
        revisionPath(at),
        { ...paging(options), include: options?.include },
        options?.signal,
        (data) => {
          if (!record(data) || typeof data.revisionId !== "string") throw invalidResponse();
          // The wire names the page `ranges`. It is `items` here, like every other list.
          const { ranges: _ranges, ...summary } = data;
          const { items, nextCursor } = parsePage<EvidenceRange>(data, "ranges");
          return { ...(summary as unknown as EvidenceRevisionSummary), items, nextCursor };
        },
      ),
    readEvents: async (at: RevisionLocator, options?: PageOptions): Promise<Page<EvidenceEvent>> =>
      read(
        `${revisionPath(at)}/events`,
        paging(options),
        options?.signal,
        (data) => parsePage(data),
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
     * Erase an end user from Learning (`eraseEvidenceSubject`). A Project key may erase a subject
     * only when every source that holds it belongs to a Project key of the same Project; if a
     * Recording or a person's source also holds it, the server answers 403 (`REQUEST_REFUSED`).
     * A user, CLI or federated token with `learning-evidence:delete` has no such limit.
     *
     * The call carries an `Idempotency-Key`. To retry after an uncertain failure, pass the same
     * `idempotencyKey` again; a fresh random key is used when you pass none. A repeat keeps the
     * first erasure time.
     */
    eraseSubject: async (
      endUserId: string,
      options: { idempotencyKey?: string; signal?: AbortSignal } = {},
    ) => {
      const key = options.idempotencyKey ?? crypto.randomUUID();
      if (!/^[\x21-\x7e]{1,128}$/u.test(key)) throw invalidRequest("idempotencyKey is invalid.");
      return write(
        "DELETE",
        `${evidence}/subjects/${segment(endUserId, "endUserId")}`,
        undefined,
        options.signal,
        { "idempotency-key": key },
      );
    },
  };
}

export type EvidenceClient = ReturnType<typeof createEvidenceClient>;
