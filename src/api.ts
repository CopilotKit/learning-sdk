import { parseBoundedJson, readBoundedBytes } from "./bounded-json.js";
import { LearningError } from "./errors.js";
import { serverEndpoint } from "./server-endpoint.js";

/** A static key or token, or a function that returns the current one on every request. */
export type Credential = string | (() => string | Promise<string>);

export interface ApiConfig {
  /** The Intelligence base URL. */
  appApiUrl: string;
  /** A Project key, or a provider for a user or federated access token. */
  apiKey: Credential;
  fetch?: typeof fetch;
  /** Milliseconds before a request is abandoned. Defaults to 15000. */
  timeoutMs?: number;
}

export interface Api {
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
  /** "none" for a 204 reply. The default is a JSON body. */
  expect?: "json" | "none";
  /** The most bytes of reply to read. Defaults to 8 KiB. */
  limit?: number;
  /** The code for a success status whose body was lost. Defaults to INVALID_RESPONSE. */
  cutOff?: "RECEIPT_UNCONFIRMED" | "INVALID_RESPONSE";
}

export interface Reply {
  status: number;
  ok: boolean;
  /** The parsed JSON body, or undefined when there was none or it was not JSON. */
  data: unknown;
}

const isToken = (value: unknown): value is string =>
  typeof value === "string" && /^[\x21-\x7e]+$/u.test(value);

function credential(source: Credential): () => Promise<string> {
  if (typeof source === "string") {
    if (!isToken(source)) throw new LearningError("INVALID_CONFIG", { status: 500 });
    return async () => source;
  }
  if (typeof source !== "function") throw new LearningError("INVALID_CONFIG", { status: 500 });
  return async () => {
    let token: unknown;
    try {
      token = await source();
    } catch (cause) {
      throw new LearningError("CREDENTIAL_UNAVAILABLE", { status: 500, cause });
    }
    if (!isToken(token)) throw new LearningError("CREDENTIAL_UNAVAILABLE", { status: 500 });
    return token;
  };
}

/** Validates the endpoint and credential once, then sends bounded requests with no redirects. */
export function createApi(config: ApiConfig): Api {
  const base = serverEndpoint(config.appApiUrl, "https:");
  const timeoutMs = config.timeoutMs ?? 15_000;
  if (!base || !Number.isFinite(timeoutMs) || timeoutMs <= 0)
    throw new LearningError("INVALID_CONFIG", { status: 500 });
  const token = credential(config.apiKey);
  const doFetch = config.fetch ?? fetch;
  return {
    base,
    async send(operation) {
      const { signal } = operation;
      const canceled = () => new LearningError("ABORTED", { status: 499, cause: signal?.reason });
      if (signal?.aborted) throw canceled();
      const bearer = await token();
      const deadline = AbortSignal.timeout(timeoutMs);
      const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(operation.query ?? {}))
        if (value !== undefined) query.set(key, String(value));
      const url = `${base}${operation.path}${query.size ? `?${query}` : ""}`;
      let response: Response;
      try {
        response = await doFetch(url, {
          method: operation.method,
          headers: {
            authorization: `Bearer ${bearer}`,
            accept: "application/json",
            ...(operation.body === undefined ? {} : { "content-type": "application/json" }),
            ...operation.headers,
          },
          redirect: "error",
          cache: "no-store",
          signal: requestSignal,
          ...(operation.body === undefined ? {} : { body: operation.body }),
        });
      } catch {
        if (signal?.aborted) throw canceled();
        // No reply: the server may or may not have acted on the request.
        throw deadline.aborted
          ? new LearningError("TIMEOUT", { status: 504, retryable: true })
          : new LearningError("CONNECTION_FAILED", { status: 503, retryable: true });
      }
      if (operation.expect === "none" && response.ok) {
        await response.body?.cancel().catch(() => {});
        return { status: response.status, ok: true, data: undefined };
      }
      const cutOff = () =>
        new LearningError(operation.cutOff ?? "INVALID_RESPONSE", { status: 502, retryable: true });
      let bytes: Uint8Array | undefined;
      try {
        bytes = await readBoundedBytes(response, operation.limit ?? 8192, requestSignal);
      } catch (error) {
        if (signal?.aborted) throw canceled();
        // A complete reply over the limit can never be a usable body. Any other failure cut it off.
        const complete = error instanceof LearningError && error.code === "RESPONSE_TOO_LARGE";
        if (response.ok && !complete) throw cutOff();
        if (response.ok) throw new LearningError("RESPONSE_TOO_LARGE", { status: 502 });
      }
      if (response.ok && bytes?.byteLength === 0) throw cutOff();
      let data: unknown;
      try {
        data = bytes && parseBoundedJson(bytes);
      } catch {
        data = undefined;
      }
      return { status: response.status, ok: response.ok, data };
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

/**
 * The error for a refused request. Intelligence replies with an RFC 9457 Problem
 * ({ code, retryable }) or a REST error ({ error: { code, retryable } }). Only an uppercase
 * code is kept, as `serverCode`. Free text is never copied.
 */
export function refusal({ status, data }: Reply): LearningError {
  let found = metadata(data);
  if (found.code === undefined && found.retryable === undefined)
    found = metadata((data as { error?: unknown } | undefined)?.error);
  const conflict = status === 409 && found.code === "IDEMPOTENCY_KEY_CONFLICT";
  // The ATIF export of a Trajectory that is still open (retry after it seals), or too big.
  const typed =
    (status === 409 && found.code === "TRAJECTORY_NOT_SEALED") ||
    (status === 413 && found.code === "TRAJECTORY_ATIF_TOO_LARGE")
      ? found.code
      : undefined;
  // Without the server's own flag, only a timeout, rate limit or server failure may pass later.
  const retryable = found.retryable ?? (status === 408 || status === 429 || status >= 500);
  return new LearningError(conflict ? "IDEMPOTENCY_KEY_CONFLICT" : (typed ?? "REQUEST_REFUSED"), {
    status,
    serverCode: found.code,
    retryable: !conflict && retryable,
  });
}
