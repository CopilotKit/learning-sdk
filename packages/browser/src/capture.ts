import { LearningError } from "@learning-sdk/core";
import { decodeCaptureToken } from "@learning-sdk/core/internal";
import { toWireEvent } from "./event.js";
import { type CaptureBatch, firstSequence, MAX_EVENT_BYTES, Outbox, sizeOf } from "./outbox.js";
import { type CaptureChannel, type OpenChannel, openCaptureChannel } from "./transport.js";

/**
 * Where capture tokens come from. A function is called for every connection, with the token
 * used before (or undefined the first time). Forward that token to your server as `resume`, so
 * a reconnect continues the same Trajectory. A string connects once and cannot reconnect.
 */
export type CaptureTokenSource = string | ((previous: string | undefined) => Promise<string>);

export interface CaptureOptions {
  token: CaptureTokenSource;
  /**
   * Called for each failure. While `error.retryable` is true, the capture keeps trying. When
   * `status` becomes "closed", it has stopped.
   */
  onError?: (error: LearningError) => void;
}

export type CaptureStatus = "connecting" | "connected" | "reconnecting" | "closed";

export interface Capture {
  /**
   * Sends one event now. Never throws. Returns false when the event was not accepted: the
   * capture has ended, or the name or value is invalid (reported to `onError`). While the
   * connection is down, events wait in a capped outbox.
   */
  log(name: string, value?: unknown): boolean;
  /** Optional: sends what is waiting and closes the Trajectory now, instead of after idling. */
  end(): void;
  /** The current Trajectory, once a token is known. It changes when a closed one is replaced. */
  readonly trajectoryId: string | undefined;
  readonly status: CaptureStatus;
}

interface ManagedCapture {
  token(previous: string | undefined, signal: AbortSignal): Promise<string>;
  onJoined(token: string): void;
  onUserChanged(): void;
  onClosed(error?: LearningError): void;
  onError(error: LearningError): void;
}

export interface CaptureDependencies {
  open?: OpenChannel;
  random?: () => number;
}

const TOKEN_TIMEOUT_MS = 10_000;
// A connection that stays up this long resets the reconnect backoff.
const STABLE_CONNECTION_MS = 30_000;
// end() waits this long for the outbox and the finish before it gives up.
const END_TIMEOUT_MS = 10_000;

const asError = (error: unknown) =>
  error instanceof LearningError ? error : new LearningError("NETWORK_ERROR", { retryable: true });

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new LearningError("TIMEOUT", { retryable: true })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Starts capturing for one user. It connects at once with a token from your server and sends
 * each logged event as it happens. It reconnects by itself, and when the server closes an idle
 * Trajectory, a token function continues on a new one.
 */
export function createCapture(
  options: CaptureOptions,
  dependencies: CaptureDependencies = {},
): Capture {
  return runCapture(options, dependencies);
}

export function createManagedCapture(managed: ManagedCapture) {
  return runCapture({ token: "", onError: managed.onError }, {}, managed);
}

function runCapture(
  options: CaptureOptions,
  dependencies: CaptureDependencies,
  managed?: ManagedCapture,
): Capture & { suspend(): void } {
  const open = dependencies.open ?? openCaptureChannel;
  const random = dependencies.random ?? Math.random;
  const outbox = new Outbox();
  let held: CaptureBatch | undefined;
  let seq = firstSequence();
  let status: CaptureStatus = "connecting";
  let ending = false;
  let current: string | undefined;
  let user: string | undefined;
  let usedString = false;
  let trajectoryId: string | undefined;
  let channel: CaptureChannel | undefined;
  let session = new AbortController();
  let failures = 0;
  let reportingDrops = false;
  let wake = () => {};
  let cancelSleep = () => {};
  let endTimer: ReturnType<typeof setTimeout> | undefined;

  const report = (error: LearningError) => {
    try {
      options.onError?.(error);
    } catch {
      // An application handler must never stop capture.
    }
  };
  const dropped = (cause?: LearningError) =>
    new LearningError("EVENTS_DROPPED", cause === undefined ? {} : { cause });

  const target = typeof window === "undefined" ? undefined : window;
  const onPageHide = (event: Event) => {
    // A page kept in the back/forward cache can come back and continue.
    if ((event as PageTransitionEvent).persisted) return;
    suspend();
  };

  function suspend() {
    // Best effort: hand everything waiting to the open socket without waiting for replies.
    if (channel && status === "connected")
      channel.flush([...(held ? [held] : []), ...outbox.drain()]);
    close();
  }

  function close(error?: LearningError) {
    if (status === "closed") return;
    status = "closed";
    clearTimeout(endTimer);
    target?.removeEventListener("pagehide", onPageHide);
    session.abort();
    cancelSleep();
    wake();
    managed?.onClosed(error);
    if (error) report(error);
  }

  async function nextToken(): Promise<string> {
    if (managed) {
      const request = new AbortController();
      try {
        return await withTimeout(
          managed.token(current, AbortSignal.any([session.signal, request.signal])),
          TOKEN_TIMEOUT_MS,
        );
      } finally {
        request.abort();
      }
    }
    const source = options.token;
    if (typeof source === "string") {
      if (usedString) throw new LearningError("TOKEN_EXPIRED");
      usedString = true;
      return source;
    }
    try {
      return await withTimeout(Promise.resolve(source(current)), TOKEN_TIMEOUT_MS);
    } catch (cause) {
      throw new LearningError("NETWORK_ERROR", {
        retryable: true,
        detail: "The capture token function failed.",
        cause,
      });
    }
  }

  /** Sends batches in order, one at a time, and seals after end(). Returns once sealed. */
  async function serve(ch: CaptureChannel, lost: Promise<never>) {
    for (;;) {
      held ??= outbox.take();
      const batch = held;
      if (batch) {
        try {
          await Promise.race([ch.events(batch, session.signal), lost]);
          held = undefined;
          reportingDrops = false;
        } catch (caught) {
          const error = asError(caught);
          // The gateway refused this batch as a whole. Count it as a gap and go on.
          if (error.code !== "INVALID_ARGUMENT") throw error;
          outbox.lose(batch.events.length + batch.dropped);
          held = undefined;
          report(dropped(error));
        }
      } else if (ending) {
        await Promise.race([ch.finish(session.signal), lost]);
        return;
      } else {
        await Promise.race([new Promise<void>((resolve) => (wake = resolve)), lost]);
      }
    }
  }

  function sleep() {
    const window = Math.min(10_000, 500 * 2 ** Math.min(++failures, 5));
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.round(window / 2 + (random() * window) / 2));
      cancelSleep = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  async function run() {
    while (status !== "closed") {
      session = new AbortController();
      let ch: CaptureChannel | undefined;
      let stable: ReturnType<typeof setTimeout> | undefined;
      let error: LearningError;
      try {
        const token = await nextToken();
        if (isClosed()) return;
        const grant = decodeCaptureToken(token);
        if (managed && user !== undefined && grant.user !== user) {
          held = undefined;
          outbox.drain();
          reportingDrops = false;
          managed.onUserChanged();
        }
        user = grant.user;
        if (trajectoryId !== undefined && grant.trajectoryId !== trajectoryId)
          // A new Trajectory. The batch on the wire may already be stored in the old one, so
          // resending it here could store it twice.
          held = undefined;
        current = token;
        trajectoryId = grant.trajectoryId;
        let reject!: (error: LearningError) => void;
        const lost = new Promise<never>((_, fail) => (reject = fail));
        lost.catch(() => {});
        ch = await open(
          {
            joinToken: grant.joinToken,
            socketUrl: grant.socketUrl,
            topic: `trajectory:${grant.trajectoryId}`,
          },
          session.signal,
          (reason) => reject(reason),
        );
        if (isClosed()) return;
        channel = ch;
        status = "connected";
        managed?.onJoined(token);
        stable = setTimeout(() => (failures = 0), STABLE_CONNECTION_MS);
        await serve(ch, lost);
        return close();
      } catch (caught) {
        error = asError(caught);
      } finally {
        clearTimeout(stable);
        channel = undefined;
        session.abort();
        ch?.close();
      }
      if (isClosed()) return;
      const renewable = managed !== undefined || typeof options.token === "function";
      if (ending) return close();
      if (error.code === "TOKEN_EXPIRED") return close(error);
      if (error.code === "TRAJECTORY_CLOSED" || error.code === "NOT_FOUND") {
        // The server closed the Trajectory. A token function continues on a new one.
        if (!renewable) return close(new LearningError("TRAJECTORY_CLOSED"));
      } else if (
        (!error.retryable && !renewable) ||
        error.code === "FORBIDDEN" ||
        (managed && !error.retryable) ||
        (error.code === "NOT_ENTITLED" && !error.retryable)
      ) {
        return close(error);
      }
      status = "reconnecting";
      if (error.code !== "TRAJECTORY_CLOSED" && error.code !== "NOT_FOUND") report(error);
      if (isClosed() || ending) return close();
      await sleep();
    }
  }

  // TypeScript narrows `status` inside run(), but close() changes it from outside.
  const isClosed = () => status === "closed";

  if (dependencies.open === undefined && typeof WebSocket === "undefined") {
    status = "closed";
    queueMicrotask(() => {
      const error = new LearningError("INVALID_CONFIG", {
        detail: "createCapture needs a browser with WebSocket.",
      });
      managed?.onClosed(error);
      report(error);
    });
  } else {
    if (!managed) target?.addEventListener("pagehide", onPageHide);
    void run();
  }

  return {
    get trajectoryId() {
      return trajectoryId;
    },
    get status() {
      return status;
    },
    log(name: string, value?: unknown): boolean {
      if (status === "closed" || ending) return false;
      let event: ReturnType<typeof toWireEvent>;
      try {
        event = toWireEvent(name, value, Date.now(), seq);
      } catch (error) {
        report(asError(error));
        return false;
      }
      if (sizeOf(event) > MAX_EVENT_BYTES) {
        report(new LearningError("INVALID_ARGUMENT", { detail: "The event is over 12 KiB." }));
        return false;
      }
      seq++;
      if (outbox.add(event) > 0 && !reportingDrops) {
        // Report once per outage, not once per event.
        reportingDrops = true;
        report(dropped());
      }
      wake();
      return true;
    },
    suspend,
    end() {
      if (status === "closed" || ending) return;
      ending = true;
      if (status !== "connected" && (managed || (!held && !outbox.pending))) return close();
      endTimer = setTimeout(() => close(), END_TIMEOUT_MS);
      wake();
    },
  };
}
