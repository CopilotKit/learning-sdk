import { readBoundedJson } from "../bounded-json.js";
import { LearningError, type LearningErrorCode } from "../errors.js";

export interface CaptureGrant {
  joinToken: string;
  realtime: { clientUrl: string; topic: string };
}

export interface CaptureBatch {
  batchId: string;
  events: readonly { type: "CUSTOM"; name: string; timestamp: number; value: { seq: number } }[];
  dropped: number;
}

export interface CaptureAck {
  highestSeq: number | null;
  accepted: number;
  rejected: number;
}

export interface CaptureChannel {
  events(batch: CaptureBatch, signal: AbortSignal): Promise<CaptureAck>;
  finish(signal: AbortSignal): Promise<void>;
  /** Page exit: send these batches and then finish, in order, without waiting for any reply. */
  exit(batches: readonly CaptureBatch[]): void;
  close(): void;
}

/** Gateway error replies, as opposed to a dropped socket. The reply proves the gateway refused first. */
const gatewayReplies = new WeakSet<LearningError>();
export const isGatewayReply = (error: unknown) =>
  error instanceof LearningError && gatewayReplies.has(error);

const fail = (code: LearningErrorCode, retryable = false) => new LearningError(code, { retryable });

/** An error that stands for a gateway reply. The capture client treats it as proof of a refusal. */
export function gatewayRefusal(code: LearningErrorCode, retryable = false) {
  const error = fail(code, retryable);
  gatewayReplies.add(error);
  return error;
}

export interface CaptureGrantOptions {
  runtimeUrl: string;
  transport?: "rest" | "single";
  headers?: HeadersInit;
  credentials?: RequestCredentials;
  /** Optional pin for the distinct gateway origin returned by the trusted application server. */
  gatewayOrigin?: string;
}

/** Build the Phoenix v2 websocket handshake URL for this one-use grant. */
const socketUrl = (realtimeUrl: string, joinToken: string) =>
  `${realtimeUrl.replace(/\/+$/, "")}/websocket?join_token=${encodeURIComponent(joinToken)}&vsn=2.0.0`;

const TIMEOUT_MS = 10_000;
const HEARTBEAT_MS = 30_000;
const MAX_REPLY_BYTES = 8192;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function endpoint(value: string, secure: "https:" | "wss:", base?: string): URL {
  const code = secure === "https:" ? "INVALID_CONFIG" : "INVALID_GRANT";
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    throw fail(code);
  }
  const plaintext = secure === "https:" ? "http:" : "ws:";
  if (
    !(url.protocol === secure || (url.protocol === plaintext && LOOPBACK.has(url.hostname))) ||
    url.username ||
    url.password ||
    url.href.includes("?") ||
    url.href.includes("#")
  )
    throw fail(code);
  return url;
}

function parseGrant(body: unknown, id: string, gatewayOrigin?: string): CaptureGrant {
  if (
    !isRecord(body) ||
    typeof body.joinToken !== "string" ||
    !body.joinToken.trim() ||
    body.joinToken.length > 4096 ||
    !isRecord(body.realtime) ||
    typeof body.realtime.clientUrl !== "string" ||
    body.realtime.topic !== `trajectory:${id}`
  )
    throw fail("INVALID_GRANT");
  const url = endpoint(body.realtime.clientUrl, "wss:");
  if (gatewayOrigin !== undefined && url.origin !== gatewayOrigin) throw fail("INVALID_GRANT");
  return {
    joinToken: body.joinToken,
    realtime: { clientUrl: url.href, topic: body.realtime.topic },
  };
}

// Only known public reasons may cross the boundary. Arbitrary upstream strings can contain secrets.
const GRANT_CODES = new Set<LearningErrorCode>([
  "TRAJECTORY_CLOSED",
  "TRAJECTORY_APP_USER_CONFLICT",
  "CONNECTION_FAILED",
  "INVALID_REQUEST",
  "IDENTITY_REQUIRED",
  "ENTITLEMENT_UNAVAILABLE",
  "INTELLIGENCE_RUNTIME_REQUIRED",
  "VALIDATION_ERROR",
  "LEARNING_CONTAINER_NOT_FOUND",
  "RATE_LIMIT_EXCEEDED",
  "INTERNAL_SERVER_ERROR",
  "MARKETPLACE_LICENSE_REQUIRED",
  "TRAJECTORIES_NOT_ENABLED",
  "TRAJECTORIES_UNAVAILABLE",
]);

export async function fetchCaptureGrant(
  options: CaptureGrantOptions,
  trajectoryId: string,
  signal: AbortSignal,
): Promise<CaptureGrant> {
  const runtime = endpoint(options.runtimeUrl, "https:", globalThis.location?.href);
  const rest = options.transport !== "single";
  const url = rest
    ? runtime.href.replace(/\/+$/, "") +
      "/trajectory/" +
      encodeURIComponent(trajectoryId) +
      "/connect"
    : runtime.href;
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const request = AbortSignal.any([signal, timeout]);
  try {
    request.throwIfAborted();
    const headers = new Headers(options.headers);
    headers.set("Content-Type", "application/json");
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      credentials: options.credentials,
      headers,
      signal: request,
      body: JSON.stringify(
        rest ? {} : { method: "trajectory/connect", params: { trajectoryId }, body: {} },
      ),
    });
    const body = await readBoundedJson(response, MAX_REPLY_BYTES, request).catch(() => undefined);
    request.throwIfAborted();
    if (!response.ok) {
      const retryable =
        response.status >= 500 || response.status === 408 || response.status === 429;
      const code =
        isRecord(body) &&
        typeof body.code === "string" &&
        GRANT_CODES.has(body.code as LearningErrorCode)
          ? (body.code as LearningErrorCode)
          : "GRANT_REFUSED";
      throw new LearningError(code, { status: response.status, retryable });
    }
    return parseGrant(body, trajectoryId, options.gatewayOrigin);
  } catch (error) {
    if (signal.aborted) throw fail("ABORTED");
    if (timeout.aborted) throw fail("TIMEOUT", true);
    throw error instanceof LearningError ? error : fail("CONNECTION_LOST", true);
  }
}

// Each gateway reason, upper-cased, is a LearningErrorCode.
type Reason = Lowercase<LearningErrorCode>;
const RETRYABLE_REASONS = new Set<Reason>([
  "connection_lost",
  "authority_unavailable",
  "api_key_authority_unavailable",
  "entitlement_unavailable",
  "trajectory_over_share",
  "trajectory_outbox_full",
  "storage_unavailable",
  "session_expired",
]);
const TERMINAL_REASONS = new Set<Reason>([
  "unauthorized",
  "token_not_trajectory_scoped",
  "trajectory_closed",
  "trajectory_in_use",
  "trajectory_not_found",
  "trajectories_unavailable",
  "trajectories_not_enabled",
  "api_key_authority_denied",
  "marketplace_license_required",
  "invalid_batch",
  "trajectory_mismatch",
  "scope_mismatch",
  "batch_too_many_events",
  "batch_too_large",
  "unsupported_event",
]);

function gatewayError(body: unknown, reply = false): LearningError {
  const reason = isRecord(body) ? body.reason : undefined;
  const code = typeof reason === "string" ? reason.toUpperCase() : "";
  const known = RETRYABLE_REASONS.has(reason as Reason) || TERMINAL_REASONS.has(reason as Reason);
  const make = reply ? gatewayRefusal : fail;
  return known
    ? make(code as LearningErrorCode, RETRYABLE_REASONS.has(reason as Reason))
    : make("CHANNEL_REFUSED");
}

function acknowledge(body: unknown, batch: CaptureBatch): CaptureAck {
  const natural = (count: unknown): count is number =>
    typeof count === "number" && Number.isSafeInteger(count) && count >= 0;
  if (isRecord(body)) {
    const { accepted, rejected, highestSeq } = body;
    if (natural(accepted) && natural(rejected) && accepted + rejected === batch.events.length) {
      if (accepted === 0 && highestSeq === null) return { accepted, rejected, highestSeq };
      if (
        accepted > 0 &&
        natural(highestSeq) &&
        batch.events.some((event) => event.value.seq === highestSeq) &&
        batch.events.filter((event) => event.value.seq <= highestSeq).length >= accepted
      )
        return { accepted, rejected, highestSeq };
    }
  }
  throw fail("PERSISTENCE_UNKNOWN");
}

interface Pending {
  ref: string;
  settle: (body: unknown, error?: LearningError) => void;
}

/** One socket consumes one token. The capture client owns reconnects and same-batch retries. */
export async function openCaptureChannel(
  grant: CaptureGrant,
  trajectoryId: string,
  signal: AbortSignal,
  onClose: (error: LearningError) => void,
): Promise<CaptureChannel> {
  if (signal.aborted) throw fail("ABORTED");
  const { joinToken, realtime } = parseGrant(grant, trajectoryId);
  let socket: WebSocket;
  try {
    socket = new WebSocket(socketUrl(realtime.clientUrl, joinToken));
  } catch {
    throw fail("CONNECTION_LOST", true);
  }
  let phase: "opening" | "joining" | "joined" | "closed" = "opening";
  const topic = realtime.topic;
  return new Promise<CaptureChannel>((resolve, reject) => {
    const lost = () => fail("CONNECTION_LOST", true);
    const timedOut = () => fail("TIMEOUT", true);
    let ref = 1;
    let pending: Pending | undefined;
    let heartbeatRef: string | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const handshake = setTimeout(() => close(timedOut()), TIMEOUT_MS);
    const cancelJoin = () => close(fail("ABORTED"));

    function close(error?: LearningError) {
      if (phase === "closed") return;
      const wasJoined = phase === "joined";
      phase = "closed";
      clearTimeout(handshake);
      clearInterval(heartbeat);
      signal.removeEventListener("abort", cancelJoin);
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      socket.close();
      const reason = error ?? fail("CHANNEL_CLOSED");
      pending?.settle(undefined, reason);
      if (!wasJoined) reject(reason);
      else if (error) onClose(error);
    }
    function send(
      joinRef: string | null,
      ref: string,
      topic: string,
      event: string,
      body: unknown,
    ) {
      try {
        if (socket.readyState !== 1) throw lost();
        socket.send(JSON.stringify([joinRef, ref, topic, event, body]));
      } catch {
        close(lost());
      }
    }
    function request(event: string, body: unknown, signal: AbortSignal): Promise<unknown> {
      if (phase !== "joined") return Promise.reject(fail("CHANNEL_CLOSED"));
      if (signal.aborted) return Promise.reject(fail("ABORTED"));
      if (pending) return Promise.reject(fail("REQUEST_IN_FLIGHT"));
      return new Promise((resolve, reject) => {
        const requestRef = String(++ref);
        const cancel = () => close(fail("ABORTED"));
        const timer = setTimeout(() => close(timedOut()), TIMEOUT_MS);
        pending = {
          ref: requestRef,
          settle: (value, error) => {
            pending = undefined;
            clearTimeout(timer);
            signal.removeEventListener("abort", cancel);
            if (error) reject(error);
            else resolve(value);
          },
        };
        signal.addEventListener("abort", cancel, { once: true });
        send("1", requestRef, topic, event, body);
      });
    }
    function joined() {
      clearTimeout(handshake);
      signal.removeEventListener("abort", cancelJoin);
      phase = "joined";
      heartbeat = setInterval(() => {
        if (heartbeatRef) return close(timedOut());
        heartbeatRef = String(++ref);
        send(null, heartbeatRef, "phoenix", "heartbeat", {});
      }, HEARTBEAT_MS);
      resolve({
        events: async (batch, signal) => acknowledge(await request("events", batch, signal), batch),
        finish: async (signal) => {
          const reply = await request("finish", {}, signal);
          if (!isRecord(reply) || reply.status !== "sealed") throw fail("PERSISTENCE_UNKNOWN");
        },
        exit: (batches) => {
          if (phase !== "joined") return;
          for (const batch of batches) send("1", String(++ref), topic, "events", batch);
          send("1", String(++ref), topic, "finish", {});
        },
        close: () => close(),
      });
    }

    signal.addEventListener("abort", cancelJoin, { once: true });
    socket.onopen = () => {
      phase = "joining";
      send("1", "1", topic, "phx_join", {});
    };
    socket.onerror = socket.onclose = () => close(lost());
    socket.onmessage = ({ data }) => {
      let frame: unknown;
      try {
        if (typeof data !== "string" || data.length > MAX_REPLY_BYTES) throw new Error();
        frame = JSON.parse(data);
      } catch {
        return close(fail("PERSISTENCE_UNKNOWN"));
      }
      if (!Array.isArray(frame) || frame.length !== 5) return close(fail("PERSISTENCE_UNKNOWN"));
      const [joinRef, messageRef, channel, event, payload] = frame;
      if (
        channel === "phoenix" &&
        joinRef === null &&
        heartbeatRef &&
        messageRef === heartbeatRef &&
        event === "phx_reply"
      ) {
        if (!isRecord(payload) || payload.status !== "ok") return close(lost());
        heartbeatRef = undefined;
        return;
      }
      if (channel !== topic || (joinRef !== "1" && joinRef !== null)) return;
      if (event === "phx_close" || event === "phx_error") return close(lost());
      if (event === "expired") return close(gatewayError(payload));
      if (joinRef !== "1" || event !== "phx_reply") return;
      const joining = phase === "joining" && messageRef === "1";
      if (!joining && (!pending || pending.ref !== messageRef)) return;
      if (
        !isRecord(payload) ||
        !isRecord(payload.response) ||
        (payload.status !== "ok" && payload.status !== "error")
      )
        return close(fail("PERSISTENCE_UNKNOWN"));
      const error = payload.status === "error" ? gatewayError(payload.response, true) : undefined;
      if (joining) {
        if (error) close(error);
        else joined();
      } else pending?.settle(payload.response, error);
    };
  });
}
