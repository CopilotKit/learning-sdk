import type { Page, PageOptions } from "@learning-sdk/core";
import { invalidResponse, parsePage, record, refusal } from "@learning-sdk/core/internal";
import type { Context } from "./context.js";
import type {
  EvidenceBatch,
  EvidenceEvent,
  EvidenceRange,
  EvidenceReceipt,
  EvidenceRevision,
  RevisionRef,
  Source,
  SourceAccess,
} from "./types.js";
import { invalidArgument, segment, text } from "./validate.js";

const MiB = 1024 * 1024;
const encoder = new TextEncoder();
const evidenceId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const headerSafe = /^[\x21-\x7e]{1,128}$/u;

const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

const revisionPath = (root: string, at: RevisionRef) => {
  if (!record(at)) throw invalidArgument("A revision is required.");
  return `${root}/learning/evidence/sources/${segment(at.sourceId, "sourceId")}/trajectories/${segment(at.trajectoryId, "trajectoryId")}/revisions/${segment(at.revisionId, "revisionId")}`;
};

const revision = (data: unknown): EvidenceRevision => {
  if (!record(data) || typeof data.revisionId !== "string") throw invalidResponse();
  const { ranges: _ranges, nextCursor: _next, ...summary } = data;
  return summary as unknown as EvidenceRevision;
};

async function write(
  context: Context,
  method: "PUT" | "DELETE",
  path: string,
  body: unknown,
  signal: AbortSignal | undefined,
  headers?: Record<string, string>,
) {
  const reply = await context.http.send({
    method,
    path,
    signal,
    expect: "none",
    ...(headers === undefined ? {} : { headers }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!reply.ok) throw refusal(reply);
}

export function evidenceResource(context: Context) {
  const sources = (root: string) => `${root}/learning/evidence/sources`;
  return {
    /**
     * Submit one redacted file on an authorized source. When an error has `retryable: true`,
     * retry later with the same `batchId` and the exact same content: the server returns the
     * original receipt. A new batch ID can store the file twice.
     */
    async submit(batch: EvidenceBatch, options: { signal?: AbortSignal } = {}) {
      if (!record(batch)) throw invalidArgument("A batch is required.");
      const { sourceId, batchId, userId, trajectoryId, format, content, gaps } = batch;
      for (const [name, id] of Object.entries({ sourceId, trajectoryId, batchId })) {
        if (typeof id !== "string" || !evidenceId.test(id))
          throw invalidArgument(`${name} must be a valid evidence ID.`);
      }
      if (text(userId, "userId").length > 1024 || /\p{Cc}/u.test(userId))
        throw invalidArgument("userId is invalid.");
      if (
        gaps !== undefined &&
        (!Array.isArray(gaps) ||
          gaps.length > 64 ||
          gaps.some((gap) => typeof gap !== "string" || !gap.length || gap.length > 256))
      )
        throw invalidArgument("Supply at most 64 gaps, each 1 to 256 characters.");
      if (!["ag-ui", "atif", "claude-code", "codex", "otlp"].includes(format))
        throw invalidArgument("format is invalid.");
      if (
        typeof content !== "string" ||
        content.length === 0 ||
        // A lone surrogate changes under UTF-8, so the receipt digest could never match.
        /[\ud800-\udfff]/u.test(content.replace(/[\ud800-\udbff][\udc00-\udfff]/gu, ""))
      )
        throw invalidArgument("content must be non-empty, well-formed text.");
      const bytes = encoder.encode(content);
      const body = JSON.stringify({
        trajectoryId,
        endUserId: userId,
        format,
        content,
        ...(gaps === undefined ? {} : { gaps }),
      });
      if (bytes.length > MiB || encoder.encode(body).length > 3 * MiB)
        throw invalidArgument("content is over 1 MiB.");
      const digest = hex(await crypto.subtle.digest("SHA-256", bytes));
      const reply = await context.http.send({
        method: "POST",
        path: `${sources(await context.root())}/${segment(sourceId, "sourceId")}/batches`,
        headers: { "idempotency-key": batchId },
        body,
        signal: options.signal,
      });
      if (!reply.ok) throw refusal(reply);
      const receipt = reply.data;
      if (
        !record(receipt) ||
        receipt.batchId !== batchId ||
        receipt.sourceId !== sourceId ||
        receipt.trajectoryId !== trajectoryId ||
        typeof receipt.revisionId !== "string" ||
        receipt.revisionId.length === 0 ||
        !Number.isSafeInteger(receipt.eventCount) ||
        (receipt.eventCount as number) < 1 ||
        receipt.sha256 !== digest
      )
        throw invalidResponse("The receipt does not match the batch.");
      return {
        sourceId,
        batchId,
        trajectoryId,
        revisionId: receipt.revisionId,
        eventCount: receipt.eventCount as number,
        sha256: digest,
      } satisfies EvidenceReceipt;
    },

    /** Sealed revisions. Filter by Trajectory, or by a CopilotKit thread linked to it. */
    listRevisions: (options: PageOptions & { trajectoryId?: string; threadId?: string } = {}) =>
      context.list<EvidenceRevision>(
        (root) => `${root}/learning/evidence/revisions`,
        options,
        () => ({ trajectoryId: options.trajectoryId, threadId: options.threadId }),
        (data) => parsePage(data),
      ),

    /** One sealed revision's summary. */
    getRevision: (
      at: RevisionRef,
      options: { includeMetadata?: boolean; signal?: AbortSignal } = {},
    ) =>
      context.get(
        (root) => revisionPath(root, at),
        { limit: 1, include: options.includeMetadata ? "metadata" : undefined },
        options.signal,
        revision,
      ),

    /** The ranges (accepted files) that produced a revision. */
    listRanges: (at: RevisionRef, options: PageOptions = {}) =>
      context.list<EvidenceRange>(
        (root) => revisionPath(root, at),
        options,
        () => ({}),
        (data) => parsePage<EvidenceRange>(data, "ranges"),
      ),

    /** The sealed events of a revision. */
    listEvents: (at: RevisionRef, options: PageOptions = {}) =>
      context.list<EvidenceEvent>(
        (root) => `${revisionPath(root, at)}/events`,
        options,
        () => ({}),
        (data) => parsePage(data),
        16 * MiB,
      ),

    /** One event of a revision, by its native event ID. */
    getEvent: (at: RevisionRef, eventId: string, options: { signal?: AbortSignal } = {}) =>
      context.get(
        (root) => `${revisionPath(root, at)}/event`,
        { eventId: text(eventId, "eventId") },
        options.signal,
        (data): EvidenceEvent & { offset: number } => {
          if (
            !record(data) ||
            data.id !== eventId ||
            !Number.isSafeInteger(data.offset) ||
            (data.offset as number) < 0 ||
            !record(data.event)
          )
            throw invalidResponse();
          return { id: data.id, event: data.event, offset: data.offset as number };
        },
        16 * MiB,
      ),
  };
}

export function sourcesResource(context: Context) {
  const path = (root: string, sourceId?: string) =>
    `${root}/learning/evidence/sources${sourceId === undefined ? "" : `/${segment(sourceId, "sourceId")}`}`;
  const source = (data: unknown): Source => {
    if (!record(data) || typeof data.sourceId !== "string") throw invalidResponse();
    return data as unknown as Source;
  };
  return {
    list: (options: PageOptions = {}) =>
      context.list<Source>(
        (root) => path(root),
        options,
        () => ({}),
        (data) => {
          const page = parsePage<unknown>(data);
          return { ...page, items: page.items.map(source) } satisfies Page<Source>;
        },
      ),

    /** A source's access, consent and health. */
    get: (sourceId: string, options: { signal?: AbortSignal } = {}) =>
      context.get((root) => `${path(root, sourceId)}/health`, {}, options.signal, source),

    /**
     * Grant or revoke a source. `authority: "contributor"` records the contributor's own consent;
     * `"operator"` is the Project operator's switch. Both apply independently.
     */
    async setAccess(
      sourceId: string,
      change: {
        access: SourceAccess;
        authority: "contributor" | "operator";
        signal?: AbortSignal;
      },
    ) {
      if (!record(change) || (change.access !== "granted" && change.access !== "revoked"))
        throw invalidArgument('access must be "granted" or "revoked".');
      if (change.authority !== "contributor" && change.authority !== "operator")
        throw invalidArgument('authority must be "contributor" or "operator".');
      // One fixed state, so a repeat is harmless: the server takes no Idempotency-Key here.
      await write(
        context,
        "PUT",
        path(await context.root(), sourceId),
        { access: change.access, authority: change.authority },
        change.signal,
      );
    },
  };
}

export function usersResource(context: Context) {
  return {
    /**
     * Erase everything Learning holds about one of your app's users. Pass your own
     * `idempotencyKey` to retry after an uncertain failure; otherwise a random one is sent.
     *
     * A Project key may erase a user only when every source that holds the user belongs to a
     * Project key of this Project. Otherwise the server answers FORBIDDEN, and an access token
     * with `learning-evidence:delete` is needed.
     */
    async erase(userId: string, options: { idempotencyKey?: string; signal?: AbortSignal } = {}) {
      const key = options.idempotencyKey ?? crypto.randomUUID();
      if (typeof key !== "string" || !headerSafe.test(key))
        throw invalidArgument("idempotencyKey must be 1 to 128 visible ASCII characters.");
      await write(
        context,
        "DELETE",
        `${await context.root()}/learning/evidence/subjects/${segment(userId, "userId")}`,
        undefined,
        options.signal,
        { "idempotency-key": key },
      );
    },
  };
}
