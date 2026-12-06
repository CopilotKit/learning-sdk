import { LearningError } from "../errors.js";
import {
  addLoss,
  type CollectorBatch,
  emptyQueue,
  enqueue,
  firstSequence,
  type Queue,
  takeBatch,
} from "./batch.js";
import {
  type CaptureBatch,
  type CaptureChannel,
  type CaptureGrant,
  isGatewayReply,
  openCaptureChannel,
} from "./transport.js";

export interface CaptureOptions {
  connect: (trajectoryId: string, signal: AbortSignal) => Promise<CaptureGrant>;
  trajectoryId?: string;
}

export interface CaptureFinish {
  /** The gateway acknowledged finish. */
  status: "sealed";
  trajectoryId: string;
}

// A joined channel retries a write once when the gateway reports a transient storage condition.
const retryOnSameChannel = new Set([
  "PERSISTENCE_UNKNOWN",
  "STORAGE_UNAVAILABLE",
  "TRAJECTORY_OVER_SHARE",
  "TRAJECTORY_OUTBOX_FULL",
]);
// The first attempt of these may have reached storage, so a second failure proves nothing.
const ambiguousFirstAttempt = new Set(["PERSISTENCE_UNKNOWN", "STORAGE_UNAVAILABLE"]);
// A gateway reply with one of these codes means it refused before it stored anything. A dropped
// socket uses CONNECTION_LOST too, but has no reply, so it proves nothing.
const refusedBeforeWrite = new Set([
  "ENTITLEMENT_UNAVAILABLE",
  "TRAJECTORY_OVER_SHARE",
  "TRAJECTORY_OUTBOX_FULL",
]);

// Finish refuses while another connection still owns the ID. The gateway drops a stale client
// socket after 60 s without a heartbeat, and reaps a dead node's owners after its 30 s lease.
// Retrying for 90 s covers both before the capture reports the seal unconfirmed.
const IN_USE_WINDOW_MS = 90_000;
// A finish that has to wait for a reconnect gives up after this long. The gateway keeps the ID
// open for 120 s after the last socket leaves, so a rejoin within the wait still finds it.
const FINISH_RECOVERY_MS = 30_000;
const JOIN_MS = 10_000;
// Reconnect waits are 1, 2, 4, 8, then 10 s at most, each drawn from the upper half of its
// window so clients that a gateway restart drops together come back spread out. Seven failures
// in a row pause the capture. A connection that stays joined for 30 s restores the budget.
const MAX_RECONNECTS = 7;
const STABLE_CONNECTION_MS = 30_000;

type Phase = "idle" | "connecting" | "joined" | "waiting" | "paused" | "done";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  promise.catch(() => {});
  return { promise, resolve, reject };
}

const asError = (error: unknown) =>
  error instanceof LearningError ? error : new LearningError("CONNECTION_FAILED");
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * One capture is one Trajectory: start() joins, emit() queues, finish() seals. A single loop owns
 * the connection. It sends one batch at a time, resends a batch it never saw acknowledged under
 * its original ID, and reconnects to the same Trajectory after a dropped link. It never changes
 * the Trajectory ID: a closed Trajectory is a typed error, and the caller starts a new capture.
 */
export function createCapture(options: CaptureOptions, open = openCaptureChannel) {
  const trajectoryId = options.trajectoryId ?? crypto.randomUUID();
  let phase: Phase = "idle";
  let channel: CaptureChannel | undefined;
  let queue: Queue = emptyQueue();
  let held: CaptureBatch | undefined;
  // True from the moment the held batch is handed to the channel until its ACK or a refusal.
  let sending = false;
  let uncertain = false;
  // The held batch whose ACK would resolve `uncertain`. Undefined once that batch is lost.
  let uncertainBatch: string | undefined;
  let nextSeq = firstSequence();
  let failures = 0;
  let generation = 0;
  let joinedBefore = false;
  let finishing = false;
  let sealRequested = false;
  let session = new AbortController();
  let wake = () => {};
  let cancelSleep = () => {};
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let starting: ReturnType<typeof deferred<void>> | undefined;
  const ended = deferred<CaptureFinish>();
  const joinHandlers = new Set<(trajectoryId: string) => void>();

  const target = typeof window === "undefined" ? undefined : window;
  const onPageHide = (event: Event) => {
    // A page kept in the back/forward cache (persisted) can return and continue.
    if ((event as PageTransitionEvent).persisted) return;
    if (phase === "joined") {
      // Phoenix keeps frames in order on one socket, and the gateway handles finish after every
      // batch before it, so finish seals only a complete capture. Delivery is best effort.
      const batches: CaptureBatch[] = held ? [held] : [];
      let rest = queue;
      while (rest.events.length > 0 || rest.dropped > 0) {
        const next = takeBatch(rest);
        batches.push(next.batch);
        rest = next.queue;
      }
      channel?.exit(batches);
    }
    terminate(new LearningError("CAPTURE_STOPPED"));
  };
  target?.addEventListener("pagehide", onPageHide);

  // TypeScript narrows `phase` within one function, but terminate() changes it from outside.
  const isDone = () => phase === "done";

  function terminate(outcome: LearningError | CaptureFinish) {
    if (phase === "done") return;
    phase = "done";
    clearTimeout(deadline);
    target?.removeEventListener("pagehide", onPageHide);
    queue = emptyQueue();
    held = undefined;
    session.abort();
    cancelSleep();
    wake();
    if (outcome instanceof LearningError) {
      ended.reject(outcome);
      starting?.reject(outcome);
    } else ended.resolve(outcome);
    starting = undefined;
  }

  function loseOffline(batch: CollectorBatch) {
    if (!joinedBefore || phase === "done" || finishing) return;
    queue = {
      ...queue,
      dropped: addLoss(addLoss(queue.dropped, batch.events.length), batch.dropped ?? 0),
    };
  }

  /** Move the head of the queue into the held batch, which is the one on the wire. */
  function hold() {
    if (held || (queue.events.length === 0 && queue.dropped === 0)) return;
    const next = takeBatch(queue);
    held = next.batch;
    queue = next.queue;
  }

  function ingest(batch: CollectorBatch): number {
    if (phase === "joined" && !finishing) {
      const result = enqueue(queue, batch, nextSeq);
      queue = result.queue;
      nextSeq = result.nextSeq;
      hold();
      wake();
      return result.accepted;
    }
    loseOffline(batch);
    return 0;
  }

  function armDeadline() {
    if (finishing && deadline === undefined)
      deadline = setTimeout(
        () => terminate(new LearningError("PERSISTENCE_UNKNOWN")),
        FINISH_RECOVERY_MS,
      );
  }

  /** Join once: a grant, then a socket, within JOIN_MS. A late channel is closed, not leaked. */
  async function join(signal: AbortSignal, lost: (error: LearningError) => void) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new LearningError("TIMEOUT", { retryable: true }));
        session.abort();
      }, JOIN_MS);
    });
    const attempt = (async () => {
      const grant = await options.connect(trajectoryId, signal);
      signal.throwIfAborted();
      const opened = await open(grant, trajectoryId, signal, lost);
      if (signal.aborted) {
        opened.close();
        throw new LearningError("ABORTED");
      }
      return opened;
    })();
    attempt.catch(() => {});
    try {
      return await Promise.race([attempt, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function write(ch: CaptureChannel, batch: CaptureBatch) {
    let first: LearningError;
    try {
      return await ch.events(batch, session.signal);
    } catch (error) {
      first = asError(error);
      if (session.signal.aborted || !retryOnSameChannel.has(first.code)) throw first;
    }
    // A retry shares the exact joined channel, batch ID, event sequences and losses.
    try {
      return await ch.events(batch, session.signal);
    } catch (error) {
      const second = asError(error);
      // The first attempt may have reached storage. A later refusal cannot prove it did not.
      if (ambiguousFirstAttempt.has(first.code)) {
        uncertain = true;
        uncertainBatch = batch.batchId;
        throw new LearningError(second.code, { retryable: second.retryable });
      }
      throw second;
    }
  }

  async function seal(ch: CaptureChannel) {
    const until = Date.now() + IN_USE_WINDOW_MS;
    for (let attempt = 0; ; attempt++) {
      try {
        sealRequested = true;
        return await ch.finish(session.signal);
      } catch (error) {
        const wait = Math.min(5_000, 500 * 2 ** attempt);
        if (
          !(error instanceof LearningError) ||
          error.code !== "TRAJECTORY_IN_USE" ||
          Date.now() + wait > until
        )
          throw error;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, wait);
          session.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new LearningError("SEAL_UNCONFIRMED"));
            },
            { once: true },
          );
        });
      }
    }
  }

  /** Send queued batches in order, then seal when finish() was called. Returns once sealed. */
  async function serve(ch: CaptureChannel, lost: Promise<never>) {
    for (;;) {
      hold();
      if (held) {
        sending = true;
        await Promise.race([write(ch, held), lost]);
        sending = false;
        if (held.batchId === uncertainBatch) {
          uncertain = false;
          uncertainBatch = undefined;
        }
        held = undefined;
      } else if (finishing) {
        // A batch with no receipt may or may not be stored, so a seal would claim too much.
        if (uncertain) throw new LearningError("PERSISTENCE_UNKNOWN");
        await Promise.race([seal(ch), lost]);
        return;
      } else {
        await Promise.race([new Promise<void>((resolve) => (wake = resolve)), lost]);
      }
    }
  }

  /** A lost connection keeps the queue and any batch without a receipt. A gateway refusal stored nothing. */
  function account(error: LearningError) {
    const wasSending = sending;
    sending = false;
    const refused =
      isGatewayReply(error) &&
      (refusedBeforeWrite.has(error.code) || error.code === "CONNECTION_LOST");
    if (held && wasSending && !refused) {
      uncertain = true;
      uncertainBatch = held.batchId;
    }
    if (!refused) return;
    let dropped = addLoss(queue.dropped, queue.events.length);
    if (held) dropped = addLoss(addLoss(dropped, held.events.length), held.dropped);
    // Losing the uncertain batch leaves its first attempt unknown for good.
    if (held?.batchId === uncertainBatch) uncertainBatch = undefined;
    queue = { events: [], dropped };
    held = undefined;
    sending = false;
  }

  async function run() {
    while (!isDone()) {
      session = new AbortController();
      phase = "connecting";
      let ch: CaptureChannel | undefined;
      let error: LearningError;
      let reject!: (error: LearningError) => void;
      const lost = new Promise<never>((_, fail) => (reject = fail));
      // A dropped socket takes effect at once, so a late event is counted, not queued for a rejoin.
      const drop = (dropped: LearningError) => {
        if (phase === "joined") phase = "waiting";
        reject(dropped);
      };
      lost.catch(() => {});
      try {
        ch = await join(session.signal, drop);
        if (isDone()) return ch.close();
        channel = ch;
        joinedBefore = true;
        generation++;
        phase = "joined";
        clearTimeout(deadline);
        deadline = undefined;
        const stable = setTimeout(() => {
          failures = 0;
        }, STABLE_CONNECTION_MS);
        starting?.resolve();
        starting = undefined;
        const current = generation;
        // A collector may emit inside its handler, so it runs after this transition settles.
        for (const handler of joinHandlers)
          queueMicrotask(() => {
            if (phase === "joined" && generation === current) handler(trajectoryId);
          });
        try {
          await serve(ch, lost);
          return terminate({ status: "sealed", trajectoryId });
        } finally {
          clearTimeout(stable);
        }
      } catch (caught) {
        error = asError(caught);
        if (isDone()) return;
        if (error.code === "TRAJECTORY_CLOSED" && sealRequested)
          // The finish was sent and its reply was lost. The Trajectory is closed, so it sealed.
          error = new LearningError("SEAL_UNCONFIRMED");
        account(error);
      } finally {
        channel = undefined;
        session.abort();
        ch?.close();
      }
      if (!error.retryable || (!joinedBefore && finishing)) return terminate(error);
      if (!joinedBefore) {
        // The first join failed: nothing was captured. start() may try again.
        phase = "paused";
        starting?.reject(error);
        starting = undefined;
        return;
      }
      if (!finishing && failures >= MAX_RECONNECTS) {
        phase = "paused";
        const stopped = uncertain
          ? new LearningError("PERSISTENCE_UNKNOWN")
          : new LearningError(error.code, { status: error.status });
        starting?.reject(stopped);
        starting = undefined;
        return;
      }
      const window = Math.min(10_000, 500 * 2 ** Math.min(++failures, 5));
      phase = "waiting";
      armDeadline();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.round(window / 2 + (Math.random() * window) / 2));
        cancelSleep = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  }

  return {
    get trajectoryId() {
      return trajectoryId;
    },
    /** Join the gateway. Concurrent calls share one attempt. Call again after a pause to resume. */
    async start() {
      if (phase === "done") throw new LearningError("CAPTURE_STOPPED");
      if (phase !== "joined") {
        starting ??= deferred<void>();
        if (phase === "idle" || phase === "paused") {
          failures = 0;
          void run();
        }
        await starting.promise;
      }
      return { status: "started" as const, trajectoryId };
    },
    /**
     * Queue one CUSTOM event. Returns false when the capture is not accepting events. Throws
     * INVALID_EVENT for a `seq` key in an object value: the SDK owns that key. Other values that
     * are not objects are sent as `{ data: value }`.
     */
    emit(name: string, value: unknown, timestamp = Date.now()): boolean {
      if (isObject(value) && Object.hasOwn(value, "seq"))
        throw new LearningError("INVALID_EVENT", { detail: "The key seq is reserved." });
      return ingest({ events: [{ type: "CUSTOM", name, value, timestamp }] }) > 0;
    },
    /** A collector owns one joined channel. Late callbacks cannot enter a later join. */
    createEventSink() {
      const bound = generation;
      const attached = phase === "joined" && !finishing;
      return (batch: CollectorBatch) => {
        if (!attached || (batch.trajectoryId !== undefined && batch.trajectoryId !== trajectoryId))
          return;
        if (generation === bound) ingest(batch);
        else loseOffline(batch);
      };
    },
    /** Attach the collector and its sink on each successful join. Returns a function to detach. */
    onJoined(handler: (trajectoryId: string) => void) {
      joinHandlers.add(handler);
      if (phase === "joined") handler(trajectoryId);
      return () => {
        joinHandlers.delete(handler);
      };
    },
    /**
     * Stop accepting events, send what is queued and seal. Repeated calls return the same result.
     * A lost connection is retried for 30 s before this rejects with PERSISTENCE_UNKNOWN.
     */
    finish(): Promise<CaptureFinish> {
      if (phase === "idle" || (phase === "paused" && !joinedBefore))
        return Promise.reject(new LearningError("CAPTURE_NOT_STARTED"));
      if (!finishing) {
        finishing = true;
        if (phase === "paused") terminate(new LearningError("PERSISTENCE_UNKNOWN"));
        else {
          if (phase !== "joined") armDeadline();
          wake();
        }
      }
      return ended.promise;
    },
  };
}
export type TrajectoryCapture = ReturnType<typeof createCapture>;
