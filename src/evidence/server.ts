import { createHash } from "node:crypto";
import { z } from "zod";
import { BoundedJsonError, parseBoundedJson, readBoundedBytes } from "../bounded-json.js";
import { serverEndpoint } from "../server-endpoint.js";

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u);
// In Unicode mode, valid surrogate pairs match a single non-surrogate code point.
const utf8 = z.string().refine((value) => !/[\ud800-\udfff]/u.test(value));
const projectId = z
  .string()
  .regex(/^[1-9]\d{0,9}$/u)
  .refine((value) => Number(value) <= 2147483647);
const organizationId = utf8.min(1).max(255);
const contentLimit = 1024 * 1024;
const batchSchema = z.strictObject({
  sourceId: id,
  batchId: id,
  trajectoryId: id,
  appUserId: utf8
    .min(1)
    .max(255)
    .refine((value) => !/\p{Cc}/u.test(value)),
  format: z.enum(["ag-ui", "atif", "claude-code", "codex", "otlp", "recording-interpretation"]),
  content: utf8.min(1).max(contentLimit),
  gaps: z.array(utf8.min(1).max(256)).max(64).optional(),
});
const receiptSchema = z.object({
  sourceId: id,
  batchId: id,
  trajectoryId: id,
  revisionId: id,
  // The seal counts all events through this revision, across every accepted file.
  eventCount: z.int().min(1).max(2_147_483_647),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});
export type EvidenceBatch = z.infer<typeof batchSchema>;
export type EvidenceReceipt = z.infer<typeof receiptSchema>;

// Intelligence replies with an RFC 9457 Problem ({ code, retryable }) or a REST error
// ({ error: { code, retryable } }). Only an uppercase code is kept; free text never is.
const problem = z.object({
  code: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{0,127}$/u)
    .optional()
    .catch(undefined),
  retryable: z.boolean().optional().catch(undefined),
});
const problemEnvelope = problem.extend({ error: problem.optional().catch(undefined) });

/**
 * A transport or admission failure whose message excludes the response body and Project key.
 * `retryable` means the same batch ID and bytes may succeed later. `serverCode` is the
 * server's own error code, when it sent a plain uppercase one.
 */
export class EvidenceSubmissionError extends Error {
  readonly retryable: boolean;
  readonly serverCode?: string;

  constructor(
    readonly status: number,
    readonly code: string,
    options: { retryable?: boolean; serverCode?: string; cause?: unknown } = {},
  ) {
    super(code, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "EvidenceSubmissionError";
    this.retryable = options.retryable ?? false;
    this.serverCode = options.serverCode;
  }
}

function refusal(status: number, body: unknown): EvidenceSubmissionError {
  const parsed = problemEnvelope.safeParse(body).data;
  const metadata = parsed?.code || parsed?.retryable !== undefined ? parsed : parsed?.error;
  const serverCode = metadata?.code;
  const conflict = status === 409 && serverCode === "IDEMPOTENCY_KEY_CONFLICT";
  // Without the server's own flag, only a timeout, rate limit or server failure may pass later.
  const retryable = metadata?.retryable ?? (status === 408 || status === 429 || status >= 500);
  return new EvidenceSubmissionError(
    status,
    conflict ? "IDEMPOTENCY_KEY_CONFLICT" : "SUBMISSION_REFUSED",
    { serverCode, retryable: !conflict && retryable },
  );
}

/** The caller's signal stopped the call. Once sent, the batch may still be stored. */
function canceled(signal: AbortSignal): EvidenceSubmissionError {
  return new EvidenceSubmissionError(499, "ABORTED", { cause: signal.reason });
}

/** The server reported success, but its receipt was missing or cut off. The batch is probably stored. */
const unconfirmed = () =>
  new EvidenceSubmissionError(502, "RECEIPT_UNCONFIRMED", { retryable: true });

/**
 * Submit a redacted UTF-8 file on an authorized source. When an error has `retryable: true`,
 * retry later with the same batch ID and bytes; a new batch ID can store the file twice.
 */
export function createEvidenceSubmitter(config: {
  appApiUrl: string;
  organizationId: string;
  projectId: string;
  apiKey: string;
  fetch?: typeof fetch;
}) {
  const base = serverEndpoint(config.appApiUrl, "https:");
  if (
    !base ||
    !organizationId.safeParse(config.organizationId).success ||
    !projectId.safeParse(config.projectId).success ||
    !config.apiKey.trim()
  )
    throw new EvidenceSubmissionError(500, "INVALID_SUBMISSION_CONFIG");
  const path = `${base}/api/v2/organizations/${encodeURIComponent(config.organizationId)}/projects/${encodeURIComponent(config.projectId)}/learning-evidence/sources`;
  return async (input: EvidenceBatch, signal?: AbortSignal): Promise<EvidenceReceipt> => {
    if (signal?.aborted) throw canceled(signal);
    const parsed = batchSchema.safeParse(input);
    if (!parsed.success) throw new EvidenceSubmissionError(400, "INVALID_BATCH");
    const { sourceId, ...batch } = parsed.data;
    const json = JSON.stringify(batch);
    if (
      Buffer.byteLength(batch.content) > contentLimit ||
      Buffer.byteLength(json) > 3 * contentLimit
    )
      throw new EvidenceSubmissionError(400, "INVALID_BATCH");
    const deadline = AbortSignal.timeout(15000);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let response: Response;
    try {
      response = await (config.fetch ?? fetch)(`${path}/${encodeURIComponent(sourceId)}/batches`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${config.apiKey}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        redirect: "error",
        cache: "no-store",
        signal: requestSignal,
        body: json,
      });
    } catch {
      if (signal?.aborted) throw canceled(signal);
      // No reply, including the 15 s deadline: the server may or may not have stored the batch.
      throw new EvidenceSubmissionError(503, "CONNECTION_FAILED", { retryable: true });
    }
    let bytes: Uint8Array | undefined;
    try {
      bytes = await readBoundedBytes(response, 8192, requestSignal);
    } catch (error) {
      if (signal?.aborted) throw canceled(signal);
      // A complete reply over the limit can never be a receipt. Any other failure cut it off.
      const complete = error instanceof BoundedJsonError && error.reason === "too_large";
      if (response.ok && !complete) throw unconfirmed();
    }
    if (response.ok && bytes?.byteLength === 0) throw unconfirmed();
    let data: unknown;
    try {
      data = bytes && parseBoundedJson(bytes);
    } catch {
      data = undefined;
    }
    if (!response.ok) throw refusal(response.status, data);
    const receipt = receiptSchema.safeParse(data);
    if (
      !receipt.success ||
      receipt.data.batchId !== batch.batchId ||
      receipt.data.sourceId !== sourceId ||
      receipt.data.trajectoryId !== batch.trajectoryId ||
      receipt.data.sha256 !== createHash("sha256").update(batch.content).digest("hex")
    )
      throw new EvidenceSubmissionError(502, "INVALID_RECEIPT");
    return receipt.data;
  };
}
