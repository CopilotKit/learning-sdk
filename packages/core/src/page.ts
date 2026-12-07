import { LearningError } from "./errors.js";

/** One page of a cursor-paged list. */
export interface Page<T> {
  items: T[];
  /** Pass as `cursor` for the next page. Null at the end. An empty page is not the end. */
  nextCursor: string | null;
}

export interface PageOptions {
  /** A `nextCursor` from an earlier page. */
  cursor?: string;
  /** Items per page, 1 to 100. */
  limit?: number;
  signal?: AbortSignal;
}

/**
 * The result of every `list…` method. Await it for one page, or iterate it with `for await` for
 * every item on every page.
 */
export interface PageRequest<P extends Page<unknown>>
  extends PromiseLike<P>,
    AsyncIterable<P["items"][number]> {}

export const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export const invalidResponse = (detail?: string) =>
  new LearningError("INVALID_RESPONSE", detail === undefined ? {} : { detail });

/** Reads `{ <key>: [...], nextCursor }`. The page is returned as `items`. */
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
 * Builds a PageRequest. `load` reads the page at `cursor`. It also receives the first page of a
 * walk, so it can pin later pages to it (a graph revision, an event history window).
 * Awaiting reads one page. Iterating follows `nextCursor` to the end, through empty pages, and
 * refuses a cursor that repeats, so a server fault cannot loop forever.
 */
export function pageRequest<P extends Page<unknown>>(
  load: (cursor: string | undefined, first: P | undefined) => Promise<P>,
  cursor?: string,
): PageRequest<P> {
  let single: Promise<P> | undefined;
  return {
    // biome-ignore lint/suspicious/noThenProperty: a PageRequest is awaitable by design.
    then(onfulfilled, onrejected) {
      single ??= load(cursor, undefined);
      return single.then(onfulfilled, onrejected);
    },
    async *[Symbol.asyncIterator]() {
      const seen = new Set<string>();
      let first: P | undefined;
      let next = cursor;
      do {
        const page = await load(next, first);
        first ??= page;
        yield* page.items as P["items"][number][];
        next = page.nextCursor ?? undefined;
        if (next !== undefined) {
          if (seen.has(next)) throw invalidResponse("A page cursor repeated.");
          seen.add(next);
        }
      } while (next !== undefined);
    },
  };
}
