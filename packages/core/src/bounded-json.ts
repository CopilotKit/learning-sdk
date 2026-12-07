import { LearningError } from "./errors.js";

const oversized = new WeakSet<LearningError>();
/** True for the error a complete reply over the read limit raises. */
export const isOversized = (error: unknown) =>
  error instanceof LearningError && oversized.has(error);
const tooLarge = () => {
  const error = new LearningError("INVALID_RESPONSE", { detail: "The reply is too large." });
  oversized.add(error);
  return error;
};

/**
 * Reads a response body as JSON. It reads at most `limit` bytes and decodes strict UTF-8, so a
 * huge or malformed body is refused, not truncated or replaced. An abort of `signal` stops the
 * read. The body is always released.
 */
export async function readBoundedJson(
  response: Response,
  limit: number,
  signal?: AbortSignal,
): Promise<unknown> {
  return parseBoundedJson(await readBoundedBytes(response, limit, signal));
}

export async function readBoundedBytes(
  response: Response,
  limit: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) throw new LearningError("INVALID_RESPONSE");
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      if (signal?.aborted) throw new LearningError("ABORTED");
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > limit) throw tooLarge();
      chunks.push(item.value);
    }
    if (signal?.aborted) throw new LearningError("ABORTED");
  } finally {
    signal?.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export function parseBoundedJson(bytes: Uint8Array): unknown {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new LearningError("INVALID_RESPONSE");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new LearningError("INVALID_RESPONSE");
  }
}
