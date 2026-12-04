export type BoundedJsonFailure =
  | "empty"
  | "too_large"
  | "invalid_utf8"
  | "invalid_json"
  | "aborted";

/** Why a bounded read refused a body. It never carries the body. */
export class BoundedJsonError extends Error {
  constructor(readonly reason: BoundedJsonFailure) {
    super(`The response body was refused: ${reason}.`);
    this.name = "BoundedJsonError";
  }
}

/**
 * Reads a response body as JSON. It reads at most `limit` bytes and decodes strict UTF-8, so a
 * huge or malformed body is refused, not truncated or replaced. An abort of `signal` stops the
 * read. The body is always released. The one bounded reader for the SDK and the app.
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
  if (!reader) throw new BoundedJsonError("empty");
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      if (signal?.aborted) throw new BoundedJsonError("aborted");
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > limit) throw new BoundedJsonError("too_large");
      chunks.push(item.value);
    }
    if (signal?.aborted) throw new BoundedJsonError("aborted");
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
    throw new BoundedJsonError("invalid_utf8");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new BoundedJsonError("invalid_json");
  }
}
