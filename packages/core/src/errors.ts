/**
 * Every code the SDK raises. docs/ERROR-CODES.md documents each one, and a test keeps that
 * table, this list and the Python list identical.
 */
export const learningErrorCodes = [
  // Found before any request.
  "INVALID_CONFIG",
  "INVALID_ARGUMENT",
  "INVALID_ATIF",
  // The server's answer.
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
  "IDEMPOTENCY_CONFLICT",
  "NOT_ENTITLED",
  "RATE_LIMITED",
  "SERVER_ERROR",
  // No usable answer.
  "TIMEOUT",
  "NETWORK_ERROR",
  "ABORTED",
  "INVALID_RESPONSE",
  // Trajectories.
  "TRAJECTORY_NOT_SEALED",
  "TRAJECTORY_TOO_LARGE",
  "TRAJECTORY_CLOSED",
  // Host-backed evidence outbox.
  "OUTBOX_PURGE_FAILED",
  // Browser capture.
  "TOKEN_EXPIRED",
  "EVENTS_DROPPED",
] as const;

export type LearningErrorCode = (typeof learningErrorCodes)[number];

const messages: Record<LearningErrorCode, string> = {
  INVALID_CONFIG: "The SDK options are invalid.",
  INVALID_ARGUMENT: "The arguments are invalid.",
  INVALID_ATIF: "The ATIF input is invalid.",
  UNAUTHORIZED: "The credential was not accepted.",
  FORBIDDEN: "The credential may not do this.",
  NOT_FOUND: "Not found.",
  CONFLICT: "The request conflicts with the current state.",
  IDEMPOTENCY_CONFLICT: "This idempotency key was already used for a different request.",
  NOT_ENTITLED: "This feature is not enabled for the organization.",
  RATE_LIMITED: "Too many requests.",
  SERVER_ERROR: "Intelligence failed to handle the request.",
  TIMEOUT: "No reply before the deadline.",
  NETWORK_ERROR: "Intelligence could not be reached.",
  ABORTED: "The call was aborted.",
  INVALID_RESPONSE: "Intelligence sent a reply the SDK cannot use.",
  TRAJECTORY_NOT_SEALED: "The Trajectory is not sealed yet.",
  TRAJECTORY_TOO_LARGE: "The Trajectory is too large to export as ATIF.",
  TRAJECTORY_CLOSED: "The Trajectory is closed.",
  TOKEN_EXPIRED: "The capture token cannot be used again.",
  EVENTS_DROPPED: "Capture events were dropped.",
  OUTBOX_PURGE_FAILED: "The evidence outbox purge failed.",
};

export interface LearningErrorOptions {
  /** The HTTP status of the reply, when there was one. */
  status?: number;
  /** True when the same call, with the same batch ID or idempotency key, may succeed later. */
  retryable?: boolean;
  /** The server's own plain uppercase error code, for diagnostics. */
  serverCode?: string;
  /** The request ID the server sent, for support. */
  requestId?: string;
  /** Fixed text about a local check. Never a response body or a secret. */
  detail?: string;
  cause?: unknown;
}

/**
 * The one error the SDK raises. Switch on `code`. The message is a readable sentence and never
 * holds a response body, a key or a token.
 */
export class LearningError<C extends LearningErrorCode = LearningErrorCode> extends Error {
  readonly code: C;
  readonly status: number | undefined;
  readonly retryable: boolean;
  readonly serverCode: string | undefined;
  readonly requestId: string | undefined;

  constructor(code: C, options: LearningErrorOptions = {}) {
    const base = options.detail ?? messages[code] ?? code;
    super(
      options.status === undefined ? base : `${base.replace(/\.$/u, "")} (${options.status}).`,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "LearningError";
    this.code = code;
    this.status = options.status;
    this.retryable = options.retryable ?? false;
    this.serverCode = options.serverCode;
    this.requestId = options.requestId;
  }
}

export const isLearningError = (value: unknown): value is LearningError =>
  value instanceof LearningError;
