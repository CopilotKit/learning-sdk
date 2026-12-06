import { Cause, Effect, Exit } from "effect";
import {
  and,
  assign,
  cancel,
  enqueueActions,
  fromCallback,
  fromPromise,
  setup,
  stateIn,
} from "xstate";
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
  CaptureTransportError,
  GatewayRefusal,
  type openCaptureChannel,
} from "./transport.js";

export interface CaptureOptions {
  connect: (trajectoryId: string, signal: AbortSignal) => Promise<CaptureGrant>;
  trajectoryId?: string;
}
type Context = {
  trajectoryId: string;
  generation: number;
  joinedBefore: boolean;
  rotated: boolean;
  nextSeq: number;
  retry: number;
  uncertain: boolean;
  /** The held batch whose ACK would resolve `uncertain`. Null once that batch is lost. */
  uncertainBatch: string | null;
  /** finish() arrived during automatic recovery and waits for the rejoin. */
  finishPending: boolean;
  queue: Queue;
  batch: CaptureBatch | null;
  channel: CaptureChannel | null;
  error: CaptureTransportError;
};
type Event =
  | { type: "START" | "DISCONNECT" | "FINISH" | "FINISH_EXPIRED" | "EXIT" }
  | { type: "INGEST"; batch: CollectorBatch; collector: boolean; accepted?: (n: number) => void }
  | { type: "JOINED"; channel: CaptureChannel }
  | { type: "LOST"; error: CaptureTransportError };

const failure = (code: string) => new CaptureTransportError(code, false);

async function io<T>(work: () => Promise<T>, signal: AbortSignal, fallback: string) {
  const exit = await Effect.runPromiseExit(
    Effect.tryPromise({
      try: work,
      catch: (error) => (error instanceof CaptureTransportError ? error : failure(fallback)),
    }),
    { signal },
  );
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
}

const retryOnSameChannel = new Set([
  "PERSISTENCE_UNKNOWN",
  "STORAGE_UNAVAILABLE",
  "TRAJECTORY_OVER_SHARE",
  "TRAJECTORY_OUTBOX_FULL",
]);
class UncertainWrite extends CaptureTransportError {}

// Finish refuses while another connection still owns the ID. The gateway drops a stale
// client socket after 60 s without a heartbeat, and reaps a dead node's owners after its
// 30 s lease. Retrying for 90 s covers both before the capture reports the seal unconfirmed.
const IN_USE_WINDOW_MS = 90_000;
// A finish during automatic recovery waits this long for the rejoin. The gateway keeps
// the ID open for 120 s after the last socket leaves, so the rejoin still finds it.
const RECOVERY_FINISH_MS = 30_000;
// Automatic reconnects wait 1, 2, 4, 8, then 10 s at most. Each wait is drawn from the upper
// half of its window, so clients that a gateway restart drops together come back spread out.
// Seven failures in a row (at most 45 s of waiting, inside the gateway's 120 s hold) pause the
// capture, unless a finish is waiting for the rejoin. A connection that stays joined for 30 s
// restores the whole budget.
const MAX_RECONNECTS = 7;
const STABLE_CONNECTION_MS = 30_000;
const neverAborted = new AbortController().signal;

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      reject(failure("SEAL_UNCONFIRMED"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", done);
      resolve();
    }, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

const knownRefusal = new Set([
  "ENTITLEMENT_UNAVAILABLE",
  "TRAJECTORIES_ENTITLEMENT_UNAVAILABLE",
  "TRAJECTORY_OVER_SHARE",
  "TRAJECTORY_OUTBOX_FULL",
]);
// A CONNECTION_LOST reply is the gateway's owner or node-lease fence, which runs before
// the append script writes anything. A dropped socket uses the same code but has no reply.
const refusedBeforeWrite = (error: CaptureTransportError) =>
  knownRefusal.has(error.code) ||
  (error.code === "CONNECTION_LOST" && error instanceof GatewayRefusal);

export function captureMachine(options: CaptureOptions, open: typeof openCaptureChannel) {
  return setup({
    types: { context: {} as Context, events: {} as Event },
    actors: {
      connection: fromCallback<Event, { id: string }>(({ input, sendBack }) => {
        const abort = new AbortController();
        let channel: CaptureChannel | undefined;
        const lost = (error: CaptureTransportError) => {
          if (!abort.signal.aborted) sendBack({ type: "LOST", error });
        };
        void io(
          async () => {
            const grant = await options.connect(input.id, abort.signal);
            abort.signal.throwIfAborted();
            const joined = await open(grant, input.id, abort.signal, lost);
            if (abort.signal.aborted) return joined.close();
            channel = joined;
            sendBack({ type: "JOINED", channel });
          },
          abort.signal,
          "CONNECTION_FAILED",
        ).catch(lost);
        return () => {
          abort.abort();
          channel?.close();
        };
      }),
      write: fromPromise<void, Pick<Context, "batch" | "channel">>(async ({ input, signal }) => {
        const { batch, channel } = input;
        if (!channel || !batch) throw failure("PERSISTENCE_UNKNOWN");
        const send = () => io(() => channel.events(batch, signal), signal, "PERSISTENCE_UNKNOWN");
        try {
          await send();
        } catch (error) {
          if (
            signal.aborted ||
            !channel.supportsFinish ||
            !(error instanceof CaptureTransportError) ||
            !retryOnSameChannel.has(error.code)
          )
            throw error;
          // A retry shares the exact joined channel, batch ID, event sequences and losses.
          try {
            await send();
          } catch (retryError) {
            // The first attempt may have reached Redis. A later refusal cannot establish
            // rollback of that first write, even if the second attempt was never stored.
            if (
              retryError instanceof CaptureTransportError &&
              (error.code === "PERSISTENCE_UNKNOWN" || error.code === "STORAGE_UNAVAILABLE")
            )
              throw new UncertainWrite(retryError.code, retryError.retryable);
            throw retryError;
          }
        }
      }),
      seal: fromPromise<void, CaptureChannel | null>(async ({ input, signal }) => {
        if (!input) throw failure("SEAL_UNCONFIRMED");
        const deadline = Date.now() + IN_USE_WINDOW_MS;
        for (let attempt = 0; ; attempt++) {
          try {
            return await io(() => input.finish(signal), signal, "SEAL_UNCONFIRMED");
          } catch (error) {
            const wait = Math.min(5_000, 500 * 2 ** attempt);
            if (
              !(error instanceof CaptureTransportError) ||
              error.code !== "TRAJECTORY_IN_USE" ||
              Date.now() + wait > deadline
            )
              throw error;
            await pause(wait, signal);
          }
        }
      }),
    },
    guards: {
      // A pending finish belongs to the sealed ID. Never finish an empty replacement.
      rotate: ({ context }) =>
        options.trajectoryId === undefined &&
        !context.rotated &&
        !context.finishPending &&
        context.error.code === "TRAJECTORY_CLOSED",
      // A pending finish keeps reconnecting past the budget. Its own deadline ends the wait.
      recover: ({ context }) =>
        context.joinedBefore &&
        context.error.retryable &&
        (context.retry < MAX_RECONNECTS || context.finishPending),
      exhausted: ({ context }) => context.joinedBefore && context.error.retryable,
      held: ({ context }) => context.batch !== null,
      hasQueue: ({ context }) => context.queue.events.length > 0 || context.queue.dropped > 0,
      uncertain: ({ context }) => context.uncertain,
      legacy: ({ context }) => !context.channel?.supportsFinish,
    },
    delays: {
      backoff: ({ context }) => {
        const window = Math.min(10_000, 500 * 2 ** Math.min(context.retry, 5));
        return Math.round(window / 2 + (Math.random() * window) / 2);
      },
      stable: STABLE_CONNECTION_MS,
    },
    actions: {
      ingest: assign(({ context, event }) => {
        if (event.type !== "INGEST") return {};
        const { queue, nextSeq, accepted } = enqueue(
          context.queue,
          event.batch,
          context.nextSeq,
          event.collector,
        );
        event.accepted?.(accepted);
        return { queue, nextSeq };
      }),
      countOffline: assign(({ context, event }) =>
        event.type === "INGEST" && context.joinedBefore
          ? {
              queue: {
                ...context.queue,
                dropped: addLoss(
                  addLoss(context.queue.dropped, event.batch.events.length),
                  event.batch.dropped ?? 0,
                ),
              },
            }
          : {},
      ),
      holdBatch: assign(({ context }) => takeBatch(context.queue)),
      // A lost connection keeps the queue and any batch without a receipt. The rejoin of
      // the same ID resends that batch with its batch ID and seqs, which the gateway counts
      // as duplicates if it already stored them. Another principal cannot rejoin the ID:
      // Intelligence refuses a different app user. A gateway refusal stored nothing and
      // withholds the queue, so it keeps only counts.
      discard: assign(({ context, event }) => {
        // An unsolicited channel expiry provides no receipt for a concurrent write.
        const refused =
          event.type !== "LOST" &&
          event.type !== "DISCONNECT" &&
          !(context.error instanceof UncertainWrite) &&
          refusedBeforeWrite(context.error);
        if (!refused)
          return {
            channel: null,
            uncertain: context.uncertain || !!context.batch,
            uncertainBatch: context.batch?.batchId ?? context.uncertainBatch,
          };
        let dropped = addLoss(context.queue.dropped, context.queue.events.length);
        if (context.batch)
          dropped = addLoss(addLoss(dropped, context.batch.events.length), context.batch.dropped);
        // Losing the uncertain batch leaves its first attempt unknown for good.
        const uncertainBatch =
          context.batch?.batchId === context.uncertainBatch ? null : context.uncertainBatch;
        return { queue: { ...emptyQueue(), dropped }, batch: null, channel: null, uncertainBatch };
      }),
      clear: assign({ queue: () => emptyQueue(), batch: null, channel: null }),
      awaitRejoin: enqueueActions(({ enqueue }) => {
        enqueue.assign({ finishPending: true });
        enqueue.raise(
          { type: "FINISH_EXPIRED" },
          { id: "finishDeadline", delay: RECOVERY_FINISH_MS },
        );
      }),
      // The page is going away. Phoenix sends frames in order on one socket, and the gateway
      // handles finish after every batch pushed before it, so finish seals only a complete
      // capture. Replies cannot arrive, so nothing waits for them. Delivery is best effort:
      // without it the gateway seals by reconnect timeout, as before.
      sendFinalFrames: ({ context }) => {
        const { channel } = context;
        if (!channel) return;
        let queue = context.queue;
        while (queue.events.length > 0 || queue.dropped > 0) {
          const next = takeBatch(queue);
          queue = next.queue;
          channel.events(next.batch, neverAborted).catch(() => {});
        }
        if (channel.supportsFinish) channel.finish(neverAborted).catch(() => {});
      },
      disconnected: assign({ error: () => failure("DISCONNECTED") }),
      unconfirmed: assign({ error: () => failure("PERSISTENCE_UNKNOWN") }),
      // Automatic recovery stops. A held batch without a receipt stays unknown, and start()
      // can still resend it under its original batch ID.
      giveUp: assign({
        error: ({ context }) =>
          context.uncertain
            ? failure("PERSISTENCE_UNKNOWN")
            : new CaptureTransportError(context.error.code, false),
      }),
    },
  }).createMachine({
    id: "capture",
    initial: "idle",
    context: () => ({
      trajectoryId: options.trajectoryId ?? crypto.randomUUID(),
      nextSeq: firstSequence(),
      generation: 0,
      joinedBefore: false,
      rotated: false,
      retry: 0,
      uncertain: false,
      uncertainBatch: null,
      finishPending: false,
      queue: emptyQueue(),
      batch: null,
      channel: null,
      error: failure("CAPTURE_STOPPED"),
    }),
    states: {
      idle: { on: { START: "connection", FINISH: "stopped" } },
      paused: {
        on: {
          // A caller's start() is a new decision to reconnect, so it gets the full budget.
          START: { target: "connection", actions: assign({ retry: 0 }) },
          INGEST: { actions: "countOffline" },
          FINISH_EXPIRED: { target: "failed", actions: "unconfirmed" },
          FINISH: [
            {
              guard: ({ context }) => context.joinedBefore,
              target: "failed",
              actions: "unconfirmed",
            },
            { target: "stopped" },
          ],
        },
      },
      waiting: {
        after: { backoff: "connection" },
        on: {
          INGEST: { actions: "countOffline" },
          DISCONNECT: { target: "paused", actions: "disconnected" },
          FINISH: { guard: ({ context }) => !context.finishPending, actions: "awaitRejoin" },
          FINISH_EXPIRED: { target: "failed", actions: "unconfirmed" },
        },
      },
      refused: {
        always: [
          {
            guard: "rotate",
            target: "connection",
            actions: assign({
              trajectoryId: () => crypto.randomUUID(),
              nextSeq: () => firstSequence(),
              rotated: true,
              joinedBefore: false,
              uncertain: false,
              uncertainBatch: null,
              // The sealed trajectory owns the held batch and the queue. Never resend them
              // under the replacement ID.
              queue: () => emptyQueue(),
              batch: null,
            }),
          },
          {
            guard: "recover",
            target: "waiting",
            actions: assign({ retry: ({ context }) => context.retry + 1 }),
          },
          { guard: "exhausted", target: "paused", actions: "giveUp" },
          { target: "failed" },
        ],
      },
      connection: {
        invoke: { src: "connection", input: ({ context }) => ({ id: context.trajectoryId }) },
        initial: "joining",
        on: {
          DISCONNECT: [
            { guard: stateIn("#draining"), target: "failed", actions: "unconfirmed" },
            { target: "paused", actions: ["disconnected", "discard"] },
          ],
          LOST: [
            {
              guard: stateIn("#draining"),
              target: "failed",
              actions: assign({ error: ({ event }) => event.error }),
            },
            {
              target: "refused",
              actions: [assign({ error: ({ event }) => event.error }), "discard"],
            },
          ],
        },
        states: {
          joining: {
            after: {
              10000: {
                target: "#capture.refused",
                actions: assign({
                  error: () => new CaptureTransportError("CONNECTION_TIMEOUT", true),
                }),
              },
            },
            on: {
              JOINED: {
                target: "joined",
                actions: [
                  cancel("finishDeadline"),
                  assign({
                    channel: ({ event }) => event.channel,
                    joinedBefore: true,
                    rotated: false,
                    generation: ({ context }) => context.generation + 1,
                  }),
                ],
              },
              INGEST: { actions: "countOffline" },
              FINISH: [
                { guard: ({ context }) => context.finishPending },
                { guard: ({ context }) => context.joinedBefore, actions: "awaitRejoin" },
                { target: "#capture.stopped" },
              ],
              FINISH_EXPIRED: { target: "#capture.failed", actions: "unconfirmed" },
            },
          },
          joined: {
            type: "parallel",
            on: { EXIT: { target: "#capture.stopped", actions: "sendFinalFrames" } },
            // Only a connection that stays up resets the backoff. An ACK alone does not, so a
            // flapping gateway still reaches the attempt limit.
            after: { stable: { actions: assign({ retry: 0 }) } },
            states: {
              input: {
                initial: "accepting",
                states: {
                  accepting: {
                    id: "accepting",
                    tags: "accepting",
                    always: { guard: ({ context }) => context.finishPending, target: "draining" },
                    on: { INGEST: { actions: "ingest" }, FINISH: "draining" },
                  },
                  draining: { id: "draining", tags: "draining" },
                },
              },
              writer: {
                initial: "idle",
                states: {
                  idle: {
                    always: [
                      { guard: "held", target: "sending" },
                      { guard: "hasQueue", target: "sending", actions: "holdBatch" },
                      {
                        guard: and([stateIn("#draining"), "uncertain"]),
                        target: "#capture.failed",
                        actions: "unconfirmed",
                      },
                      { guard: and([stateIn("#draining"), "legacy"]), target: "#capture.stopped" },
                      { guard: stateIn("#draining"), target: "sealing" },
                    ],
                  },
                  sending: {
                    invoke: {
                      src: "write",
                      input: ({ context }) => ({
                        batch: context.batch,
                        channel: context.channel,
                      }),
                      // Only the ACK of the uncertain batch itself is its receipt.
                      onDone: {
                        target: "idle",
                        actions: assign(({ context }) => {
                          const resolved =
                            context.uncertainBatch !== null &&
                            context.batch?.batchId === context.uncertainBatch;
                          return {
                            batch: null,
                            ...(resolved ? { uncertain: false, uncertainBatch: null } : {}),
                          };
                        }),
                      },
                      onError: [
                        {
                          guard: stateIn("#draining"),
                          target: "#capture.failed",
                          actions: assign({
                            error: ({ event }) => event.error as CaptureTransportError,
                          }),
                        },
                        {
                          target: "#capture.refused",
                          actions: [
                            assign({ error: ({ event }) => event.error as CaptureTransportError }),
                            "discard",
                          ],
                        },
                      ],
                    },
                  },
                  sealing: {
                    invoke: {
                      src: "seal",
                      input: ({ context }) => context.channel,
                      onDone: "#capture.sealed",
                      onError: {
                        target: "#capture.failed",
                        actions: assign({
                          error: ({ event }) => event.error as CaptureTransportError,
                        }),
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      sealed: { type: "final", entry: "clear" },
      stopped: { type: "final", entry: "clear" },
      failed: { type: "final", entry: "clear" },
    },
  });
}
