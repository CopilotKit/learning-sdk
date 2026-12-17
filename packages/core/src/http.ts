import { isOversized, parseBoundedJson, readBoundedBytes } from "./bounded-json.js";
import { serverEndpoint } from "./endpoint.js";
import { LearningError, type LearningErrorCode } from "./errors.js";

/** A static token, or a function that returns the current one before every request. */
export type TokenSource = string | (() => string | Promise<string>);

export interface HttpConfig {
  /** The Intelligence API base URL. */
  apiUrl: string;
  token: TokenSource;
  fetch?: typeof fetch | undefined;
  /** Milliseconds before a request is abandoned. Defaults to 15000. */
  timeoutMs?: number | undefined;
}

export interface Http {
  readonly base: string;
  send(operation: Operation): Promise<Reply>;
}

export interface Operation {
  method: "GET" | "POST" | "PUT" | "DELETE";
  /** A path under the base URL, starting with "/". */
  path: string;
  query?: Record<string, string | number | undefined>;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal | undefined;
  /** Binary replies must be HTTP 200 with one of the given media types. */
  expect?: "json" | "none" | "bytes";
  mediaTypes?: readonly string[];
  /** Return 304 without reading a body, for an explicitly conditional download. */
  allowNotModified?: boolean;
  /** Include only these response headers in the reply. */
  responseHeaders?: readonly string[];
  /** The most bytes of reply to read. Defaults to 8 KiB. */
  limit?: number;
}

export interface Reply {
  status: number;
  ok: boolean;
  /** Binary bytes, parsed JSON, or undefined when there was no usable body. */
  data: unknown;
  requestId: string | undefined;
  headers?: Record<string, string>;
}

const isToken = (value: unknown): value is string =>
  typeof value === "string" && /^[\x21-\x7e]+$/u.test(value);

function tokenProvider(source: TokenSource): () => Promise<string> {
  if (typeof source === "string") {
    if (!isToken(source))
      throw new LearningError("INVALID_CONFIG", { detail: "The API key or token is invalid." });
    return async () => source;
  }
  if (typeof source !== "function")
    throw new LearningError("INVALID_CONFIG", { detail: "The API key or token is missing." });
  return async () => {
    let token: unknown;
    try {
      token = await source();
    } catch (cause) {
      throw new LearningError("UNAUTHORIZED", {
        detail: "The access token function failed.",
        cause,
      });
    }
    if (!isToken(token))
      throw new LearningError("UNAUTHORIZED", {
        detail: "The access token function returned an invalid token.",
      });
    return token;
  };
}

const requestIdPattern = /^[\x21-\x7e]{1,128}$/u;

/** Validates the endpoint and credential once, then sends bounded requests with no redirects. */
export function createHttp(config: HttpConfig): Http {
  const base = serverEndpoint(config.apiUrl, "https:");
  const timeoutMs = config.timeoutMs ?? 15_000;
  if (!base) throw new LearningError("INVALID_CONFIG", { detail: "apiUrl is not a safe URL." });
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
    throw new LearningError("INVALID_CONFIG", { detail: "timeoutMs must be positive." });
  const token = tokenProvider(config.token);
  const doFetch = config.fetch ?? ((input, init) => fetch(input, init));
  return {
    base,
    async send(operation) {
      const { signal } = operation;
      const aborted = () => new LearningError("ABORTED", { cause: signal?.reason });
      if (signal?.aborted) throw aborted();
      const bearer = await token();
      const deadline = AbortSignal.timeout(timeoutMs);
      const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(operation.query ?? {}))
        if (value !== undefined) query.set(key, String(value));
      const url = `${base}${operation.path}${query.size ? `?${query}` : ""}`;
      const binary = operation.expect === "bytes";
      let response: Response;
      try {
        response = await doFetch(url, {
          method: operation.method,
          headers: {
            authorization: `Bearer ${bearer}`,
            accept: binary
              ? [
                  ...(operation.mediaTypes ?? []),
                  "application/problem+json",
                  "application/json",
                ].join(", ")
              : "application/json",
            ...(binary ? { "accept-encoding": "identity" } : {}),
            ...(operation.body === undefined ? {} : { "content-type": "application/json" }),
            ...operation.headers,
          },
          redirect: "error",
          cache: "no-store",
          signal: requestSignal,
          ...(operation.body === undefined ? {} : { body: operation.body }),
        });
      } catch {
        if (signal?.aborted) throw aborted();
        // No reply: the server may or may not have acted on the request.
        throw deadline.aborted
          ? new LearningError("TIMEOUT", { retryable: true })
          : new LearningError("NETWORK_ERROR", { retryable: true });
      }
      const header = response.headers.get("x-request-id") ?? undefined;
      const requestId = header && requestIdPattern.test(header) ? header : undefined;
      const headers: Record<string, string> = {};
      for (const name of operation.responseHeaders ?? []) {
        const value = response.headers.get(name);
        if (value !== null) headers[name] = value;
      }
      const reply = { status: response.status, ok: response.ok, requestId };
      if (binary && operation.allowNotModified && response.status === 304) {
        await response.body?.cancel().catch(() => {});
        return { ...reply, data: undefined, headers };
      }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => {});
        throw new LearningError("INVALID_RESPONSE", {
          status: response.status,
          detail: "Redirects are refused.",
          requestId,
        });
      }
      if (binary && response.ok) {
        const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
        const encoding = response.headers.get("content-encoding")?.toLowerCase();
        if (
          response.status !== 200 ||
          !type ||
          !operation.mediaTypes?.includes(type) ||
          (encoding && encoding !== "identity")
        ) {
          await response.body?.cancel().catch(() => {});
          throw new LearningError("INVALID_RESPONSE", {
            status: response.status,
            detail: "The download has an unexpected status or content type.",
            requestId,
          });
        }
      }
      if (operation.expect === "none" && response.ok) {
        await response.body?.cancel().catch(() => {});
        return { ...reply, data: undefined, ...(operation.responseHeaders && { headers }) };
      }
      let bytes: Uint8Array | undefined;
      try {
        const limit = binary && !response.ok ? 8192 : (operation.limit ?? 8192);
        bytes = await readBoundedBytes(response, limit, requestSignal);
      } catch (error) {
        if (signal?.aborted) throw aborted();
        if (response.ok) {
          // A complete reply over the limit can never be used. Any other failure cut it off,
          // and the same request may succeed.
          if (isOversized(error))
            throw new LearningError("INVALID_RESPONSE", {
              status: response.status,
              detail: "The reply is too large.",
              requestId,
            });
          throw new LearningError("INVALID_RESPONSE", {
            status: response.status,
            retryable: true,
            detail: "The reply was cut off.",
            requestId,
          });
        }
      }
      if (response.ok && bytes?.byteLength === 0)
        throw new LearningError("INVALID_RESPONSE", {
          status: response.status,
          retryable: true,
          detail: "The reply was empty.",
          requestId,
        });
      let data: unknown;
      try {
        data = binary && response.ok ? bytes : bytes && parseBoundedJson(bytes);
      } catch {
        data = undefined;
      }
      return { ...reply, data, ...(operation.responseHeaders && { headers }) };
    },
  };
}

const serverCodePattern = /^[A-Z][A-Z0-9_]{0,127}$/u;
const metadata = (value: unknown) => {
  if (value === null || typeof value !== "object") return {};
  const { code, retryable } = value as { code?: unknown; retryable?: unknown };
  return {
    code: typeof code === "string" && serverCodePattern.test(code) ? code : undefined,
    retryable: typeof retryable === "boolean" ? retryable : undefined,
  };
};

const notEntitled = /(^|_)(LICENSE|ENTITLEMENT|NOT_ENABLED)(_|$)/u;

/** Maps an HTTP status and the server's own code to a public code. */
export function codeFor(status: number, serverCode: string | undefined): LearningErrorCode {
  if (serverCode !== undefined && notEntitled.test(serverCode)) return "NOT_ENTITLED";
  if (status === 409 && serverCode === "IDEMPOTENCY_KEY_CONFLICT") return "IDEMPOTENCY_CONFLICT";
  if (status === 409 && serverCode === "TRAJECTORY_NOT_SEALED") return "TRAJECTORY_NOT_SEALED";
  if (status === 409 && serverCode === "TRAJECTORY_CLOSED") return "TRAJECTORY_CLOSED";
  if (status === 413 && serverCode === "TRAJECTORY_ATIF_TOO_LARGE") return "TRAJECTORY_TOO_LARGE";
  if (status === 401) return "UNAUTHORIZED";
  if (status === 403) return "FORBIDDEN";
  if (status === 404 || status === 410) return "NOT_FOUND";
  if (status === 408) return "TIMEOUT";
  if (status === 409 || status === 412) return "CONFLICT";
  if (status === 429) return "RATE_LIMITED";
  if (status >= 500) return "SERVER_ERROR";
  return "INVALID_ARGUMENT";
}

/**
 * The error for a refused request. Intelligence replies with an RFC 9457 Problem
 * ({ code, retryable }) or a REST error ({ error: { code, retryable } }). Only a plain uppercase
 * code is kept, as `serverCode`. Free text is never copied.
 */
export function refusal({ status, data, requestId }: Reply): LearningError {
  let found = metadata(data);
  if (found.code === undefined && found.retryable === undefined)
    found = metadata((data as { error?: unknown } | undefined)?.error);
  const code = codeFor(status, found.code);
  // Without the server's own flag, only a timeout, rate limit or server failure may pass later.
  const byStatus =
    code === "TRAJECTORY_NOT_SEALED" ||
    (code !== "NOT_ENTITLED" && (status === 408 || status === 429 || status >= 500));
  const retryable = code === "IDEMPOTENCY_CONFLICT" ? false : (found.retryable ?? byStatus);
  return new LearningError(code, { status, serverCode: found.code, retryable, requestId });
}
