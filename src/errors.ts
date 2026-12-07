/**
 * Every code the SDK raises. The table in docs/ERROR-CODES.md documents each one and a test
 * keeps the table and this list identical.
 */
export const learningErrorCodes = [
  // Input and configuration, detected before any request.
  "INVALID_CONFIG",
  "INVALID_REQUEST",
  "INVALID_EVENT",
  "INVALID_ATIF",
  "CREDENTIAL_UNAVAILABLE",
  // Transport.
  "ABORTED",
  "TIMEOUT",
  "CONNECTION_FAILED",
  "CONNECTION_LOST",
  // A reply the SDK cannot accept.
  "INVALID_RESPONSE",
  "INVALID_RECEIPT",
  "INVALID_GRANT",
  "RESPONSE_TOO_LARGE",
  "RECEIPT_UNCONFIRMED",
  // The server's decision.
  "REQUEST_REFUSED",
  "IDEMPOTENCY_KEY_CONFLICT",
  "TRAJECTORY_NOT_SEALED",
  "TRAJECTORY_ATIF_TOO_LARGE",
  // Capture grants.
  "GRANT_REFUSED",
  "IDENTITY_REQUIRED",
  "VALIDATION_ERROR",
  "LEARNING_CONTAINER_NOT_FOUND",
  "INTELLIGENCE_RUNTIME_REQUIRED",
  "INTERNAL_SERVER_ERROR",
  "RATE_LIMIT_EXCEEDED",
  "TRAJECTORY_APP_USER_CONFLICT",
  // Capture client.
  "CAPTURE_NOT_STARTED",
  "CAPTURE_STOPPED",
  "PERSISTENCE_UNKNOWN",
  "SEAL_UNCONFIRMED",
  "CHANNEL_CLOSED",
  "CHANNEL_REFUSED",
  "REQUEST_IN_FLIGHT",
  // Gateway and grant refusals that arrive with a reason.
  "TRAJECTORY_CLOSED",
  "TRAJECTORY_IN_USE",
  "TRAJECTORY_NOT_FOUND",
  "TRAJECTORY_MISMATCH",
  "TRAJECTORY_OVER_SHARE",
  "TRAJECTORY_OUTBOX_FULL",
  "TRAJECTORIES_NOT_ENABLED",
  "TRAJECTORIES_UNAVAILABLE",
  "ENTITLEMENT_UNAVAILABLE",
  "MARKETPLACE_LICENSE_REQUIRED",
  "AUTHORITY_UNAVAILABLE",
  "API_KEY_AUTHORITY_UNAVAILABLE",
  "API_KEY_AUTHORITY_DENIED",
  "STORAGE_UNAVAILABLE",
  "SESSION_EXPIRED",
  "UNAUTHORIZED",
  "TOKEN_NOT_TRAJECTORY_SCOPED",
  "SCOPE_MISMATCH",
  "INVALID_BATCH",
  "BATCH_TOO_MANY_EVENTS",
  "BATCH_TOO_LARGE",
  "UNSUPPORTED_EVENT",
] as const;

export type LearningErrorCode = (typeof learningErrorCodes)[number];

export interface LearningErrorOptions {
  /** The HTTP status of the reply, or the status a host route should return for this error. */
  status?: number;
  /** True when the same request, with the same batch ID and bytes, may succeed later. */
  retryable?: boolean;
  /** The server's own plain uppercase error code, when it sent one. */
  serverCode?: string;
  /** Safe, fixed text about a local validation failure. Never a response body or a secret. */
  detail?: string;
  cause?: unknown;
}

/**
 * The one error the SDK raises. `code` is the stable value to switch on. The message holds the
 * code and optional fixed detail, never a response body, a key or a token.
 */
export class LearningError<C extends LearningErrorCode = LearningErrorCode> extends Error {
  readonly code: C;
  readonly status: number | undefined;
  readonly retryable: boolean;
  readonly serverCode: string | undefined;

  constructor(code: C, options: LearningErrorOptions = {}) {
    super(
      options.detail ? `${code}: ${options.detail}` : code,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "LearningError";
    this.code = code;
    this.status = options.status;
    this.retryable = options.retryable ?? false;
    this.serverCode = options.serverCode;
  }
}

export const isLearningError = (value: unknown): value is LearningError =>
  value instanceof LearningError;
