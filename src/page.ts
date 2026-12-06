import { LearningError } from "./errors.js";

/** One page of a cursor-paged list. */
export interface Page<T> {
  items: T[];
  /** Pass as `cursor` for the next page. Null at the end. An empty page is not the end. */
  nextCursor: string | null;
}

export interface PageOptions {
  cursor?: string;
  /** 1 to 100. */
  limit?: number;
  signal?: AbortSignal;
}

export const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export const invalidResponse = () => new LearningError("INVALID_RESPONSE", { status: 502 });

/** Reads `{ <key>: [...], nextCursor }`, with `items` as the usual key. Anything else is refused. */
export function parsePage<T>(data: unknown, key = "items"): Page<T> {
  const items = record(data) ? data[key] : undefined;
  if (
    !record(data) ||
    !Array.isArray(items) ||
    !(data.nextCursor === null || typeof data.nextCursor === "string")
  )
    throw invalidResponse();
  return { items: items as T[], nextCursor: data.nextCursor };
}

/**
 * Walks every page of a list and yields each item. Pass any list method, for example
 * `paginate((page) => client.listWorkflows(page))`. It follows `nextCursor` until it is null and
 * keeps going through empty pages. A cursor that repeats is refused, so a server fault cannot loop.
 */
export async function* paginate<T>(
  list: (page: PageOptions) => Promise<Page<T>>,
  options: Omit<PageOptions, "cursor"> = {},
): AsyncGenerator<T, void, undefined> {
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await list({ ...options, ...(cursor === undefined ? {} : { cursor }) });
    yield* page.items;
    cursor = page.nextCursor ?? undefined;
    if (cursor !== undefined) {
      if (seen.has(cursor)) throw invalidResponse();
      seen.add(cursor);
    }
  } while (cursor !== undefined);
}
