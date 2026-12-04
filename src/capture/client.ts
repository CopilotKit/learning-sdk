import { createActor, waitFor } from "xstate";
import { addLoss, type CollectorBatch } from "./batch.js";
import { type CaptureOptions, captureMachine } from "./machine.js";
import { CaptureTransportError, openCaptureChannel } from "./transport.js";

export interface CaptureFinish {
  status: "sealed" | "stopped";
  trajectoryId: string;
}

export function createCapture(options: CaptureOptions, open = openCaptureChannel) {
  const actor = createActor(captureMachine(options, open)).start();
  // A page that leaves for good gets a best-effort finish. A page kept in the
  // back/forward cache (persisted) can return and continue the same Trajectory.
  const target = typeof window === "undefined" ? undefined : window;
  const onPageHide = (event: Event) => {
    if (!(event as PageTransitionEvent).persisted) actor.send({ type: "EXIT" });
  };
  target?.addEventListener("pagehide", onPageHide);
  actor.subscribe({
    complete: () => target?.removeEventListener("pagehide", onPageHide),
  });
  const accepting = () => actor.getSnapshot().hasTag("accepting");
  const snapshot = () => actor.getSnapshot();
  return {
    get trajectoryId() {
      return snapshot().context.trajectoryId;
    },
    async start() {
      actor.send({ type: "START" });
      const state = await waitFor(
        actor,
        (state) =>
          state.hasTag("accepting") ||
          state.hasTag("draining") ||
          state.matches("paused") ||
          state.status === "done",
      );
      if (state.matches("paused") || state.matches("failed")) throw state.context.error;
      if (!state.hasTag("accepting")) throw new CaptureTransportError("CAPTURE_STOPPED");
      return { status: "started" as const, trajectoryId: state.context.trajectoryId };
    },
    emit(name: string, value: unknown, timestamp = Date.now()): boolean {
      let captured = false;
      actor.send({
        type: "INGEST",
        batch: { events: [{ type: "CUSTOM", name, value, timestamp }] },
        collector: false,
        accepted: (n) => {
          captured = n > 0;
        },
      });
      return captured;
    },
    /** A collector owns one joined channel. Late callbacks cannot enter a later capture or grant. */
    createEventSink() {
      const { trajectoryId, generation } = snapshot().context;
      const attached = accepting();
      return (batch: CollectorBatch) => {
        if (
          !attached ||
          trajectoryId !== snapshot().context.trajectoryId ||
          (batch.trajectoryId !== undefined && batch.trajectoryId !== trajectoryId)
        )
          return;
        if (generation === snapshot().context.generation && accepting()) {
          actor.send({ type: "INGEST", batch, collector: true });
        } else {
          const dropped = addLoss(batch.events.length, batch.dropped ?? 0);
          actor.send({ type: "INGEST", batch: { events: [], dropped }, collector: true });
        }
      };
    },
    /** Attach the collector and its sink on each successful join. */
    onJoined(handler: (trajectoryId: string) => void) {
      let generation = 0;
      const deliver = (state: ReturnType<typeof snapshot>, transitioning: boolean) => {
        if (!state.hasTag("accepting") || generation === state.context.generation) return;
        generation = state.context.generation;
        if (!transitioning) return handler(state.context.trajectoryId);
        // A collector may emit its first event inside this callback. Finish the actor's
        // current transition first so emit can synchronously report queue admission.
        queueMicrotask(() => {
          if (
            generation === state.context.generation &&
            generation === snapshot().context.generation &&
            accepting()
          )
            handler(state.context.trajectoryId);
        });
      };
      const subscription = actor.subscribe((state) => deliver(state, true));
      deliver(snapshot(), false);
      return () => {
        generation = -1;
        subscription.unsubscribe();
      };
    },
    disconnect() {
      actor.send({ type: "DISCONNECT" });
    },
    stop() {
      actor.send({ type: "FINISH" });
    },
    async finish(): Promise<CaptureFinish> {
      actor.send({ type: "FINISH" });
      const state = await waitFor(actor, (state) => state.status === "done");
      if (state.matches("failed")) throw state.context.error;
      return {
        status: state.matches("sealed") ? "sealed" : "stopped",
        trajectoryId: state.context.trajectoryId,
      };
    },
  };
}
export type TrajectoryCapture = ReturnType<typeof createCapture>;
