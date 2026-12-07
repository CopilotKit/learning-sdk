import { LearningError, type LearningErrorCode } from "@learning-sdk/core";
import type { CaptureBatch } from "./outbox.js";

export interface Grant {
  joinToken: string;
  /** The gateway's browser socket endpoint, ending in /client. */
  socketUrl: string;
  topic: string;
}

export interface CaptureAck {
  highestSeq: number | null;
  accepted: number;
  rejected: number;
}

export interface CaptureChannel {
  events(batch: CaptureBatch, signal: AbortSignal): Promise<CaptureAck>;
  finish(signal: AbortSignal): Promise<void>;
  /** For a closing page: send these batches in order without waiting for replies. */
  flush(batches: readonly CaptureBatch[]): void;
  close(): void;
}

export type OpenChannel = (
  grant: Grant,
  signal: AbortSignal,
  onClose: (error: LearningError) => void,
) => Promise<CaptureChannel>;

const TIMEOUT_MS = 10_000;
const HEARTBEAT_MS = 30_000;
const MAX_FRAME_BYTES = 8192;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const fail = (code: LearningErrorCode, retryable = false, serverCode?: string) =>
  new LearningError(code, { retryable, ...(serverCode === undefined ? {} : { serverCode }) });
const lost = () => fail("NETWORK_ERROR", true);
const timedOut = () => fail("TIMEOUT", true);
const garbled = () => fail("INVALID_RESPONSE", true);

/** Gateway reasons, mapped to a public code and whether a later attempt may succeed. */
const REASONS: Record<string, [LearningErrorCode, boolean]> = {
  connection_lost: ["NETWORK_ERROR", true],
  authority_unavailable: ["SERVER_ERROR", true],
  api_key_authority_unavailable: ["SERVER_ERROR", true],
  storage_unavailable: ["SERVER_ERROR", true],
  trajectory_over_share: ["SERVER_ERROR", true],
  trajectory_outbox_full: ["SERVER_ERROR", true],
  trajectory_in_use: ["CONFLICT", true],
  entitlement_unavailable: ["NOT_ENTITLED", true],
  session_expired: ["UNAUTHORIZED", true],
  unauthorized: ["UNAUTHORIZED", false],
  token_not_trajectory_scoped: ["UNAUTHORIZED", false],
  scope_mismatch: ["UNAUTHORIZED", false],
  trajectory_mismatch: ["UNAUTHORIZED", false],
  api_key_authority_denied: ["FORBIDDEN", false],
  trajectory_closed: ["TRAJECTORY_CLOSED", false],
  trajectory_not_found: ["NOT_FOUND", false],
  trajectories_unavailable: ["NOT_ENTITLED", false],
  trajectories_not_enabled: ["NOT_ENTITLED", false],
  marketplace_license_required: ["NOT_ENTITLED", false],
  invalid_batch: ["INVALID_ARGUMENT", false],
  batch_too_many_events: ["INVALID_ARGUMENT", false],
  batch_too_large: ["INVALID_ARGUMENT", false],
  unsupported_event: ["INVALID_ARGUMENT", false],
};

/** Only known reasons cross into an error. An unknown one is treated as a passing failure. */
export function gatewayError(body: unknown): LearningError {
  const reason = isRecord(body) && typeof body.reason === "string" ? body.reason : "";
  const known = Object.hasOwn(REASONS, reason) ? REASONS[reason] : undefined;
  if (!known) return fail("SERVER_ERROR", true);
  return fail(known[0], known[1], reason.toUpperCase());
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
        batch.events.some((event) => event.value.seq === highestSeq)
      )
        return { accepted, rejected, highestSeq };
    }
  }
  throw garbled();
}

/** The Phoenix v2 websocket URL for one join token. */
export const socketUrl = (grant: Grant) =>
  `${grant.socketUrl.replace(/\/+$/u, "")}/websocket?join_token=${encodeURIComponent(grant.joinToken)}&vsn=2.0.0`;

interface Pending {
  ref: string;
  settle: (body: unknown, error?: LearningError) => void;
}

/**
 * Opens a socket with one join token and joins the Trajectory's topic. The socket consumes the
 * token. One request is in flight at a time; replies on one socket arrive in order.
 */
export const openCaptureChannel: OpenChannel = async (grant, signal, onClose) => {
  if (signal.aborted) throw fail("ABORTED");
  let socket: WebSocket;
  try {
    socket = new WebSocket(socketUrl(grant));
  } catch {
    throw lost();
  }
  let phase: "opening" | "joining" | "joined" | "closed" = "opening";
  const topic = grant.topic;
  return new Promise<CaptureChannel>((resolve, reject) => {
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
      const reason = error ?? lost();
      pending?.settle(undefined, reason);
      if (!wasJoined) reject(reason);
      else if (error) onClose(error);
    }
    function send(
      joinRef: string | null,
      messageRef: string,
      event: string,
      body: unknown,
      to = topic,
    ) {
      try {
        if (socket.readyState !== 1) throw lost();
        socket.send(JSON.stringify([joinRef, messageRef, to, event, body]));
      } catch {
        close(lost());
      }
    }
    function request(event: string, body: unknown, requestSignal: AbortSignal): Promise<unknown> {
      if (phase !== "joined") return Promise.reject(lost());
      if (requestSignal.aborted) return Promise.reject(fail("ABORTED"));
      if (pending) return Promise.reject(fail("CONFLICT", true));
      return new Promise((resolveRequest, rejectRequest) => {
        const requestRef = String(++ref);
        const cancel = () => close(fail("ABORTED"));
        const timer = setTimeout(() => close(timedOut()), TIMEOUT_MS);
        pending = {
          ref: requestRef,
          settle: (value, error) => {
            pending = undefined;
            clearTimeout(timer);
            requestSignal.removeEventListener("abort", cancel);
            if (error) rejectRequest(error);
            else resolveRequest(value);
          },
        };
        requestSignal.addEventListener("abort", cancel, { once: true });
        send("1", requestRef, event, body);
      });
    }
    function joined() {
      clearTimeout(handshake);
      signal.removeEventListener("abort", cancelJoin);
      phase = "joined";
      heartbeat = setInterval(() => {
        if (heartbeatRef) return close(timedOut());
        heartbeatRef = String(++ref);
        send(null, heartbeatRef, "heartbeat", {}, "phoenix");
      }, HEARTBEAT_MS);
      resolve({
        events: async (batch, requestSignal) =>
          acknowledge(await request("events", batch, requestSignal), batch),
        finish: async (requestSignal) => {
          const reply = await request("finish", {}, requestSignal);
          if (!isRecord(reply) || reply.status !== "sealed") throw garbled();
        },
        flush: (batches) => {
          if (phase !== "joined") return;
          for (const batch of batches) send("1", String(++ref), "events", batch);
        },
        close: () => close(),
      });
    }

    signal.addEventListener("abort", cancelJoin, { once: true });
    socket.onopen = () => {
      phase = "joining";
      send("1", "1", "phx_join", {});
    };
    socket.onerror = socket.onclose = () => close(lost());
    socket.onmessage = ({ data }) => {
      let frame: unknown;
      try {
        if (typeof data !== "string" || data.length > MAX_FRAME_BYTES) throw new Error();
        frame = JSON.parse(data);
      } catch {
        return close(garbled());
      }
      if (!Array.isArray(frame) || frame.length !== 5) return close(garbled());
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
        return close(garbled());
      const error = payload.status === "error" ? gatewayError(payload.response) : undefined;
      if (joining) {
        if (error) close(error);
        else joined();
      } else pending?.settle(payload.response, error);
    };
  });
};
