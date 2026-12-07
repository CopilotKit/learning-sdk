import { Cause, Effect, Exit } from "effect";
import { createActor, setup } from "xstate";
import { readBoundedJson } from "../bounded-json.js";
import { SDK_HEADER, sdkHeader } from "../sdk-header.js";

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
  readonly supportsFinish: boolean;
  events(batch: CaptureBatch, signal: AbortSignal): Promise<CaptureAck>;
  finish(signal: AbortSignal): Promise<void>;
  close(): void;
}

export class CaptureTransportError extends Error {
  constructor(
    readonly code: string,
    readonly retryable = false,
  ) {
    super(code);
    this.name = "CaptureTransportError";
  }
}

/** An error reply from the gateway to one request. A dropped socket is never one. */
export class GatewayRefusal extends CaptureTransportError {}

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
  const code = secure === "https:" ? "INVALID_RUNTIME_URL" : "INVALID_GRANT";
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    throw new CaptureTransportError(code);
  }
  const plaintext = secure === "https:" ? "http:" : "ws:";
  if (
    !(url.protocol === secure || (url.protocol === plaintext && LOOPBACK.has(url.hostname))) ||
    url.username ||
    url.password ||
    url.href.includes("?") ||
    url.href.includes("#")
  )
    throw new CaptureTransportError(code);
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
    throw new CaptureTransportError("INVALID_GRANT");
  const url = endpoint(body.realtime.clientUrl, "wss:");
  if (gatewayOrigin !== undefined && url.origin !== gatewayOrigin)
    throw new CaptureTransportError("INVALID_GRANT");
  return {
    joinToken: body.joinToken,
    realtime: { clientUrl: url.href, topic: body.realtime.topic },
  };
}

// Only known public reasons may cross the boundary. Arbitrary upstream strings can contain secrets.
const GRANT_CODES = new Set([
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
  const timeout = new AbortController();
  const deadline = setTimeout(() => timeout.abort(), TIMEOUT_MS);
  const read = Effect.tryPromise({
    try: async (interrupted) => {
      const request = AbortSignal.any([signal, interrupted, timeout.signal]);
      request.throwIfAborted();
      const headers = new Headers(options.headers);
      headers.set("Content-Type", "application/json");
      headers.set(SDK_HEADER, sdkHeader());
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
          isRecord(body) && typeof body.code === "string" && GRANT_CODES.has(body.code)
            ? body.code
            : "GRANT_REFUSED";
        // Unmodified Runtime masks the upstream closed code as CONNECTION_FAILED/409.
        // Only positive, status-matched closure authorizes rotating a trajectory ID.
        if (code === "TRAJECTORY_CLOSED" && response.status !== 409)
          throw new CaptureTransportError("GRANT_REFUSED", retryable);
        throw new CaptureTransportError(code, retryable);
      }
      return parseGrant(body, trajectoryId, options.gatewayOrigin);
    },
    catch: (error) => {
      if (signal.aborted) return new CaptureTransportError("ABORTED");
      if (timeout.signal.aborted) return new CaptureTransportError("TIMEOUT", true);
      return error instanceof CaptureTransportError
        ? error
        : new CaptureTransportError("CONNECTION_LOST", true);
    },
  });
  try {
    const result = await Effect.runPromiseExit(read, { signal });
    if (Exit.isSuccess(result)) return result.value;
    if (signal.aborted) throw new CaptureTransportError("ABORTED");
    throw Cause.squash(result.cause);
  } finally {
    clearTimeout(deadline);
  }
}

const RETRYABLE_REASONS = new Set([
  "connection_lost",
  "authority_unavailable",
  "api_key_authority_unavailable",
  "entitlement_unavailable",
  "trajectory_over_share",
  "trajectory_outbox_full",
  "storage_unavailable",
  "session_expired",
]);
const TERMINAL_REASONS = new Set([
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

function gatewayError(body: unknown, reply = false): CaptureTransportError {
  const Refusal = reply ? GatewayRefusal : CaptureTransportError;
  const reason = isRecord(body) ? body.reason : undefined;
  if (typeof reason === "string") {
    if (RETRYABLE_REASONS.has(reason)) return new Refusal(reason.toUpperCase(), true);
    if (TERMINAL_REASONS.has(reason)) return new Refusal(reason.toUpperCase());
  }
  return new Refusal("CHANNEL_REFUSED");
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
  throw new CaptureTransportError("PERSISTENCE_UNKNOWN");
}

const lifetime = setup({
  types: { events: {} as { type: "OPEN" } | { type: "JOIN" } | { type: "END" } },
}).createMachine({
  initial: "opening",
  on: { END: ".closed" },
  states: {
    opening: { on: { OPEN: "joining" } },
    joining: { on: { JOIN: "joined" } },
    joined: {},
    closed: { type: "final" },
  },
});

interface Pending {
  ref: string;
  settle: (body: unknown, error?: CaptureTransportError) => void;
}

/** One socket consumes one token. The capture actor owns reconnects and same-batch retries. */
export async function openCaptureChannel(
  grant: CaptureGrant,
  trajectoryId: string,
  signal: AbortSignal,
  onClose: (error: CaptureTransportError) => void,
): Promise<CaptureChannel> {
  if (signal.aborted) throw new CaptureTransportError("ABORTED");
  const { joinToken, realtime } = parseGrant(grant, trajectoryId);
  let socket: WebSocket;
  try {
    socket = new WebSocket(socketUrl(realtime.clientUrl, joinToken));
  } catch {
    throw new CaptureTransportError("CONNECTION_LOST", true);
  }
  const state = createActor(lifetime).start();
  const topic = realtime.topic;
  return new Promise<CaptureChannel>((resolve, reject) => {
    const lost = () => new CaptureTransportError("CONNECTION_LOST", true);
    const timedOut = () => new CaptureTransportError("TIMEOUT", true);
    let ref = 1;
    let pending: Pending | undefined;
    let heartbeatRef: string | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const handshake = setTimeout(() => close(timedOut()), TIMEOUT_MS);
    const cancelJoin = () => close(new CaptureTransportError("ABORTED"));

    function close(error?: CaptureTransportError) {
      const snapshot = state.getSnapshot();
      if (snapshot.matches("closed")) return;
      state.send({ type: "END" });
      clearTimeout(handshake);
      clearInterval(heartbeat);
      signal.removeEventListener("abort", cancelJoin);
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      socket.close();
      const reason = error ?? new CaptureTransportError("CHANNEL_CLOSED");
      pending?.settle(undefined, reason);
      if (!snapshot.matches("joined")) reject(reason);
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
      if (!state.getSnapshot().matches("joined"))
        return Promise.reject(new CaptureTransportError("CHANNEL_CLOSED"));
      if (signal.aborted) return Promise.reject(new CaptureTransportError("ABORTED"));
      if (pending) return Promise.reject(new CaptureTransportError("REQUEST_IN_FLIGHT"));
      return new Promise((resolve, reject) => {
        const requestRef = String(++ref);
        const cancel = () => close(new CaptureTransportError("ABORTED"));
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
    function joined(body: Record<string, unknown>) {
      const supportsFinish = body.supportsFinish === true;
      clearTimeout(handshake);
      signal.removeEventListener("abort", cancelJoin);
      state.send({ type: "JOIN" });
      heartbeat = setInterval(() => {
        if (heartbeatRef) return close(timedOut());
        heartbeatRef = String(++ref);
        send(null, heartbeatRef, "phoenix", "heartbeat", {});
      }, HEARTBEAT_MS);
      resolve({
        supportsFinish,
        events: async (batch, signal) => {
          const payload = supportsFinish ? batch : { events: batch.events, dropped: batch.dropped };
          return acknowledge(await request("events", payload, signal), batch);
        },
        finish: async (signal) => {
          if (!supportsFinish) throw new CaptureTransportError("FINISH_UNSUPPORTED");
          const reply = await request("finish", {}, signal);
          if (!isRecord(reply) || reply.status !== "sealed")
            throw new CaptureTransportError("PERSISTENCE_UNKNOWN");
        },
        close: () => close(),
      });
    }

    signal.addEventListener("abort", cancelJoin, { once: true });
    socket.onopen = () => {
      state.send({ type: "OPEN" });
      send("1", "1", topic, "phx_join", {});
    };
    socket.onerror = socket.onclose = () => close(lost());
    socket.onmessage = ({ data }) => {
      let frame: unknown;
      try {
        if (typeof data !== "string" || data.length > MAX_REPLY_BYTES) throw new Error();
        frame = JSON.parse(data);
      } catch {
        return close(new CaptureTransportError("PERSISTENCE_UNKNOWN"));
      }
      if (!Array.isArray(frame) || frame.length !== 5)
        return close(new CaptureTransportError("PERSISTENCE_UNKNOWN"));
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
      const joining = state.getSnapshot().matches("joining") && messageRef === "1";
      if (!joining && (!pending || pending.ref !== messageRef)) return;
      if (
        !isRecord(payload) ||
        !isRecord(payload.response) ||
        (payload.status !== "ok" && payload.status !== "error")
      )
        return close(new CaptureTransportError("PERSISTENCE_UNKNOWN"));
      const error = payload.status === "error" ? gatewayError(payload.response, true) : undefined;
      if (joining) {
        if (error) close(error);
        else joined(payload.response);
      } else pending?.settle(payload.response, error);
    };
  });
}
