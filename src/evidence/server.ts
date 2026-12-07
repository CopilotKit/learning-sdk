import { createHash } from "node:crypto";
import { z } from "zod";
import { readBoundedJson } from "../bounded-json.js";
import { SDK_HEADER, sdkHeader } from "../sdk-header.js";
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
  eventCount: z.int().min(0).max(2_147_483_647),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});
export type EvidenceBatch = z.infer<typeof batchSchema>;
export type EvidenceReceipt = z.infer<typeof receiptSchema>;

/** A transport or admission failure safe to log without the content or project key. */
export class EvidenceSubmissionError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
    this.name = "EvidenceSubmissionError";
  }
}

/** Submit a redacted UTF-8 file on an authorized source. Retry uncertain replies with the same batch and bytes. */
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
          [SDK_HEADER]: sdkHeader(),
        },
        redirect: "error",
        cache: "no-store",
        signal: requestSignal,
        body: json,
      });
    } catch {
      throw new EvidenceSubmissionError(503, "CONNECTION_FAILED");
    }
    const data = await readBoundedJson(response, 8192, requestSignal).catch(() => null);
    if (!response.ok) {
      const conflict =
        response.status === 409 &&
        z.object({ code: z.literal("IDEMPOTENCY_KEY_CONFLICT") }).safeParse(data).success;
      throw new EvidenceSubmissionError(
        response.status,
        conflict ? "IDEMPOTENCY_KEY_CONFLICT" : "SUBMISSION_REFUSED",
      );
    }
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
