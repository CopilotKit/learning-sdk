import { afterEach, expect, it, vi } from "vitest";
import { LearningError } from "../src/capture";
import { createCapture } from "../src/capture/client";
import {
  type CaptureAck,
  type CaptureBatch,
  type CaptureChannel,
  gatewayRefusal,
  type openCaptureChannel,
} from "../src/capture/transport";

function at<T>(array: readonly T[], index: number): T {
  const value = array[index];
  if (value === undefined) throw new Error(`Missing item at ${index}`);
  return value;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const lost = () => new LearningError("CONNECTION_LOST", { retryable: true });

function fixture(id?: string) {
  const batches: CaptureBatch[] = [];
  const writes: ReturnType<typeof deferred<CaptureAck>>[] = [];
  const sealed = deferred<void>();
  const channel: CaptureChannel = {
    events: vi.fn((batch) => {
      const write = deferred<CaptureAck>();
      batches.push(batch);
      writes.push(write);
      return write.promise;
    }),
    finish: vi.fn(() => sealed.promise),
    exit: vi.fn(),
    close: vi.fn(),
  };
  const grant = {
    joinToken: "token",
    realtime: { clientUrl: "ws://localhost/socket", topic: "trajectory:test" },
  };
  const connect = vi.fn(async () => grant);
  const open = vi.fn<typeof openCaptureChannel>().mockResolvedValue(channel);
  const capture = createCapture({ connect, trajectoryId: id }, open);
  const ack = (i: number, rejected = 0) => {
    const events = at(batches, i).events;
    const accepted = events.length - rejected;
    at(writes, i).resolve({
      accepted,
      rejected,
      highestSeq: accepted ? at(events, accepted - 1).value.seq : null,
    });
  };
  /** The gateway drops the current socket. */
  const drop = (call = open.mock.calls.length - 1) => at(open.mock.calls, call)[3](lost());
  return { capture, connect, grant, open, channel, batches, writes, sealed, ack, drop };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("shares concurrent starts, closes ingress at finish and seals only after both ACKs", async () => {
  const f = fixture("chosen");
  const [a, b] = await Promise.all([f.capture.start(), f.capture.start()]);
  expect(a).toEqual({ status: "started", trajectoryId: "chosen" });
  expect(a).toEqual(b);
  expect(f.connect).toHaveBeenCalledTimes(1);
  expect(f.capture.emit("a", { x: 1 })).toBe(true);
  await vi.waitFor(() => expect(f.writes).toHaveLength(1));
  expect(f.capture.emit("b", { message: "before" })).toBe(true);
  const finish = f.capture.finish();
  expect(f.capture.emit("late", {})).toBe(false);
  expect(f.channel.finish).not.toHaveBeenCalled();
  f.ack(0);
  await vi.waitFor(() => expect(f.writes).toHaveLength(2));
  expect(at(at(f.batches, 1).events, 0)).toMatchObject({ name: "b", value: { message: "before" } });
  expect(at(f.batches, 0).batchId).not.toBe(at(f.batches, 1).batchId);
  f.ack(1, 1);
  await vi.waitFor(() => expect(f.channel.finish).toHaveBeenCalledTimes(1));
  f.sealed.resolve();
  await expect(finish).resolves.toEqual({ status: "sealed", trajectoryId: "chosen" });
  await expect(f.capture.finish()).resolves.toEqual({ status: "sealed", trajectoryId: "chosen" });
  expect(f.channel.close).toHaveBeenCalledTimes(1);
});

it("refuses a reserved seq key with a typed error and wraps only values that are not objects", async () => {
  const f = fixture();
  expect(f.capture.emit("before.start", {})).toBe(false);
  await f.capture.start();
  expect(() => f.capture.emit("x", { seq: "mine" })).toThrowError(
    expect.objectContaining({ code: "INVALID_EVENT" }),
  );
  expect(f.capture.emit("text", "plain")).toBe(true);
  await vi.waitFor(() => expect(f.writes).toHaveLength(1));
  const [only] = at(f.batches, 0).events;
  expect(only).toMatchObject({ name: "text", value: { data: "plain" } });
});

it("rejects finish() on a capture that never joined", async () => {
  const f = fixture();
  await expect(f.capture.finish()).rejects.toMatchObject({ code: "CAPTURE_NOT_STARTED" });
});

it("retries an ambiguous write once on the same channel, then resends it after a rejoin and seals", async () => {
  vi.useFakeTimers();
  const f = fixture("owner");
  await f.capture.start();
  f.capture.emit("final", { done: true });
  const finish = f.capture.finish();
  await vi.advanceTimersByTimeAsync(0);
  at(f.writes, 0).reject(new LearningError("PERSISTENCE_UNKNOWN", { retryable: true }));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.batches).toHaveLength(2);
  expect(f.batches[1]).toEqual(f.batches[0]);
  at(f.writes, 1).reject(new LearningError("PERSISTENCE_UNKNOWN", { retryable: true }));
  await vi.advanceTimersByTimeAsync(2000);
  // The rejoin sends the identical batch, ID and sequence numbers again.
  expect(f.connect).toHaveBeenCalledTimes(2);
  expect(f.batches).toHaveLength(3);
  expect(f.batches[2]).toEqual(f.batches[0]);
  f.ack(2);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.channel.finish).toHaveBeenCalledTimes(1);
  f.sealed.resolve();
  await expect(finish).resolves.toEqual({ status: "sealed", trajectoryId: "owner" });
});

it("never seals while a sent batch has no receipt, and reports PERSISTENCE_UNKNOWN", async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.capture.start();
  f.capture.emit("first", {});
  await vi.advanceTimersByTimeAsync(0);
  at(f.writes, 0).reject(lost());
  await vi.advanceTimersByTimeAsync(2000);
  // The rejoin resends the batch, then the connection drops before its ACK, for good.
  f.open.mockRejectedValue(lost());
  f.drop();
  const finish = f.capture.finish();
  const settled = expect(finish).rejects.toMatchObject({ code: "PERSISTENCE_UNKNOWN" });
  await vi.advanceTimersByTimeAsync(31_000);
  await settled;
  expect(f.channel.finish).not.toHaveBeenCalled();
});

it("never seals on unauthorized writes or flushes the queued private tail", async () => {
  const f = fixture();
  await f.capture.start();
  f.capture.emit("first", {});
  f.capture.emit("private", {});
  const finish = f.capture.finish();
  await vi.waitFor(() => expect(f.writes).toHaveLength(1));
  at(f.writes, 0).reject(new LearningError("UNAUTHORIZED"));
  await expect(finish).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  expect(f.channel.finish).not.toHaveBeenCalled();
  expect(f.batches).toHaveLength(1);
  expect(f.capture.emit("after", {})).toBe(false);
});

it("keeps the Trajectory ID and surfaces TRAJECTORY_CLOSED instead of rotating to a new one", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const { trajectoryId } = await f.capture.start();
  f.capture.emit("kept", {});
  f.open.mockRejectedValueOnce(new LearningError("TRAJECTORY_CLOSED"));
  f.drop();
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.connect).toHaveBeenCalledTimes(2);
  expect(f.capture.trajectoryId).toBe(trajectoryId);
  expect(f.capture.emit("more", {})).toBe(false);
  await expect(f.capture.finish()).rejects.toMatchObject({ code: "TRAJECTORY_CLOSED" });
  expect(f.capture.trajectoryId).toBe(trajectoryId);
});

it.each(["TRAJECTORY_CLOSED", "GRANT_REFUSED"] as const)(
  "ends the capture on a first-join refusal %s and keeps the ID",
  async (code) => {
    const f = fixture("caller");
    f.open.mockRejectedValueOnce(new LearningError(code));
    await expect(f.capture.start()).rejects.toMatchObject({ code });
    expect(f.connect).toHaveBeenCalledTimes(1);
    expect(f.capture.trajectoryId).toBe("caller");
    await expect(f.capture.start()).rejects.toMatchObject({ code: "CAPTURE_STOPPED" });
  },
);

it("lets start() try again after a retryable first-join failure", async () => {
  const f = fixture("again");
  f.open.mockRejectedValueOnce(new LearningError("CONNECTION_LOST", { retryable: true }));
  await expect(f.capture.start()).rejects.toMatchObject({ code: "CONNECTION_LOST" });
  await expect(f.capture.start()).resolves.toEqual({ status: "started", trajectoryId: "again" });
  expect(f.capture.emit("now", {})).toBe(true);
});

it("bounds the tail, accounts oversized UTF-8 events once, and keeps counts per batch", async () => {
  const f = fixture();
  await f.capture.start();
  f.capture.emit("first", {});
  for (let i = 0; i < 100; i++) expect(f.capture.emit("queued", i)).toBe(true);
  expect(f.capture.emit("overflow", {})).toBe(false);
  expect(f.capture.emit("oversize", "鳥".repeat(6_000))).toBe(false);
  const finish = f.capture.finish();
  await vi.waitFor(() => expect(f.writes).toHaveLength(1));
  f.ack(0);
  await vi.waitFor(() => expect(f.writes).toHaveLength(2));
  expect(at(f.batches, 1).events).toHaveLength(50);
  expect(at(f.batches, 1).dropped).toBe(2);
  f.ack(1);
  await vi.waitFor(() => expect(f.writes).toHaveLength(3));
  expect(at(f.batches, 2).events).toHaveLength(50);
  expect(at(f.batches, 2).dropped).toBe(0);
  f.ack(2);
  f.sealed.resolve();
  await finish;
});

it("a lost connection keeps the queued tail and sends it after the held batch with continuing seqs", async () => {
  vi.useFakeTimers();
  const f = fixture("tail");
  await f.capture.start();
  f.capture.emit("first", {});
  await vi.waitFor(() => expect(f.writes).toHaveLength(1));
  f.capture.emit("second", {});
  at(f.writes, 0).reject(lost());
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.connect).toHaveBeenCalledTimes(2);
  expect(f.batches[1]).toEqual(f.batches[0]);
  f.ack(1);
  await vi.waitFor(() => expect(f.writes).toHaveLength(3));
  const first = at(at(f.batches, 0).events, 0).value.seq;
  expect(f.batches[2]).toMatchObject({
    events: [{ name: "second", value: { seq: first + 1 } }],
    dropped: 0,
  });
});

it("counts events emitted while the link is down and reports them in the next batch", async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.capture.start();
  f.drop();
  expect(f.capture.emit("offline", {})).toBe(false);
  await vi.advanceTimersByTimeAsync(2000);
  await vi.waitFor(() => expect(f.writes).toHaveLength(1));
  expect(f.batches[0]).toMatchObject({ events: [], dropped: 1 });
});

it("a refusal before the write stored nothing, so the same ID rejoins and counts the withheld events once", async () => {
  vi.useFakeTimers();
  const f = fixture("owned");
  await f.capture.start();
  f.capture.emit("private", {});
  f.capture.emit("tail", {});
  await vi.advanceTimersByTimeAsync(0);
  at(f.writes, 0).reject(gatewayRefusal("ENTITLEMENT_UNAVAILABLE", true));
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.connect).toHaveBeenCalledTimes(2);
  expect(f.batches[1]).toMatchObject({ events: [], dropped: 2 });
  f.ack(1);
  await vi.advanceTimersByTimeAsync(0);
  const finish = f.capture.finish();
  await vi.advanceTimersByTimeAsync(0);
  f.sealed.resolve();
  await expect(finish).resolves.toMatchObject({ status: "sealed" });
});

it("a lease-fenced reply stored nothing, but a dropped socket proves nothing and resends the batch", async () => {
  vi.useFakeTimers();
  const fenced = fixture("fenced");
  await fenced.capture.start();
  fenced.capture.emit("refused", {});
  await vi.advanceTimersByTimeAsync(0);
  at(fenced.writes, 0).reject(gatewayRefusal("CONNECTION_LOST", true));
  await vi.advanceTimersByTimeAsync(2000);
  expect(fenced.batches[1]).toMatchObject({ events: [], dropped: 1 });

  const dropped = fixture("dropped");
  await dropped.capture.start();
  dropped.capture.emit("maybe-stored", {});
  await vi.advanceTimersByTimeAsync(0);
  at(dropped.writes, 0).reject(lost());
  await vi.advanceTimersByTimeAsync(2000);
  expect(dropped.batches[1]).toEqual(dropped.batches[0]);
});

it("scope expiry during a pending write cannot prove a rollback, so the rejoin resends the batch", async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.capture.start();
  f.capture.emit("private", {});
  await vi.advanceTimersByTimeAsync(0);
  at(f.open.mock.calls, 0)[3](new LearningError("ENTITLEMENT_UNAVAILABLE", { retryable: true }));
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.batches).toHaveLength(2);
  expect(f.batches[1]).toEqual(f.batches[0]);
});

it("binds a collector sink to one join, replaces its seq, and counts losses outside that join", async () => {
  vi.useFakeTimers();
  const f = fixture("current");
  await f.capture.start();
  const sink = f.capture.createEventSink();
  sink({
    events: [
      { type: "CUSTOM", name: "thread.linked", timestamp: 1700000000000, value: { seq: 1, t: 1 } },
    ],
    dropped: 5,
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.batches[0]).toMatchObject({
    dropped: 5,
    events: [{ timestamp: 1700000000000, value: { t: 1 } }],
  });
  expect(at(at(f.batches, 0).events, 0).value.seq).not.toBe(1);
  f.ack(0);
  await vi.advanceTimersByTimeAsync(0);
  // A foreign Trajectory never enters, not even its loss counts.
  sink({ trajectoryId: "other", events: [], dropped: 9 });
  f.drop();
  // A sink bound to the old join cannot enter the new one. Its events count as lost.
  sink({ events: [{ type: "CUSTOM", name: "stale", timestamp: 2, value: {} }], dropped: 4 });
  await vi.advanceTimersByTimeAsync(2000);
  await vi.waitFor(() => expect(f.batches).toHaveLength(2));
  expect(f.batches[1]).toMatchObject({ events: [], dropped: 5 });
});

it("lets a join subscriber emit synchronously and observe the real admission result", async () => {
  const f = fixture();
  const observed: boolean[] = [];
  f.capture.onJoined(() => {
    observed.push(f.capture.emit("joined", {}));
  });
  await f.capture.start();
  await vi.waitFor(() => expect(observed).toEqual([true]));
  await vi.waitFor(() => expect(f.batches[0]?.events[0]?.name).toBe("joined"));
});

it("retries finish while a stale peer still holds the ID, then seals", async () => {
  vi.useFakeTimers();
  const f = fixture("stale-peer");
  await f.capture.start();
  vi.mocked(f.channel.finish)
    .mockRejectedValueOnce(gatewayRefusal("TRAJECTORY_IN_USE"))
    .mockRejectedValueOnce(gatewayRefusal("TRAJECTORY_IN_USE"));
  const finish = f.capture.finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.channel.finish).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(f.channel.finish).toHaveBeenCalledTimes(3);
  f.sealed.resolve();
  await expect(finish).resolves.toEqual({ status: "sealed", trajectoryId: "stale-peer" });
});

it("stops retrying finish once a stale peer outlasts the gateway's socket timeout", async () => {
  vi.useFakeTimers();
  const f = fixture("held");
  await f.capture.start();
  vi.mocked(f.channel.finish).mockRejectedValue(gatewayRefusal("TRAJECTORY_IN_USE"));
  const settled = expect(f.capture.finish()).rejects.toMatchObject({ code: "TRAJECTORY_IN_USE" });
  await vi.advanceTimersByTimeAsync(120_000);
  await settled;
  const calls = vi.mocked(f.channel.finish).mock.calls.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.channel.finish).toHaveBeenCalledTimes(calls);
});

it("keeps a failed seal as the result of every later finish", async () => {
  const f = fixture("id");
  await f.capture.start();
  const finish = f.capture.finish();
  f.sealed.reject(new LearningError("SEAL_UNCONFIRMED"));
  await expect(finish).rejects.toMatchObject({ code: "SEAL_UNCONFIRMED" });
  await expect(f.capture.finish()).rejects.toMatchObject({ code: "SEAL_UNCONFIRMED" });
  expect(f.channel.finish).toHaveBeenCalledTimes(1);
  expect(f.channel.close).toHaveBeenCalledTimes(1);
});

it("a closed Trajectory after a lost finish reply reports the seal as unconfirmed", async () => {
  vi.useFakeTimers();
  const f = fixture("closing");
  await f.capture.start();
  f.sealed.reject(lost());
  const settled = expect(f.capture.finish()).rejects.toMatchObject({ code: "SEAL_UNCONFIRMED" });
  await vi.advanceTimersByTimeAsync(0);
  f.open.mockRejectedValueOnce(new LearningError("TRAJECTORY_CLOSED"));
  await vi.advanceTimersByTimeAsync(2000);
  await settled;
});

it("a finish during automatic recovery waits for the rejoin and then seals", async () => {
  vi.useFakeTimers();
  const f = fixture("recovering");
  await f.capture.start();
  f.drop();
  const finish = f.capture.finish();
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.connect).toHaveBeenCalledTimes(2);
  await vi.waitFor(() => expect(f.channel.finish).toHaveBeenCalledTimes(1));
  f.sealed.resolve();
  await expect(finish).resolves.toEqual({ status: "sealed", trajectoryId: "recovering" });
});

it("a finish during recovery reports unknown persistence once the reconnect takes 30 s", async () => {
  vi.useFakeTimers();
  const f = fixture("offline");
  await f.capture.start();
  f.open.mockRejectedValue(lost());
  f.drop();
  const finish = f.capture.finish();
  const outcome = vi.fn();
  finish.catch(outcome);
  await vi.advanceTimersByTimeAsync(29_000);
  expect(outcome).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(finish).rejects.toMatchObject({ code: "PERSISTENCE_UNKNOWN" });
  expect(f.channel.finish).not.toHaveBeenCalled();
});

it("leaving the page hands the held and queued batches and finish to the channel, then stops", async () => {
  vi.stubGlobal("window", new EventTarget());
  const f = fixture("leaving");
  await f.capture.start();
  f.capture.emit("first", {});
  await vi.waitFor(() => expect(f.writes).toHaveLength(1));
  f.capture.emit("last", {});
  window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: false }));
  expect(f.channel.exit).toHaveBeenCalledTimes(1);
  const sent = vi.mocked(f.channel.exit).mock.calls[0]?.[0] ?? [];
  expect(sent.map((batch) => batch.events.map((event) => event.name))).toEqual([
    ["first"],
    ["last"],
  ]);
  expect(f.capture.emit("after", {})).toBe(false);
  await expect(f.capture.finish()).rejects.toMatchObject({ code: "CAPTURE_STOPPED" });
});

it("a page kept in the back/forward cache keeps capturing the same Trajectory", async () => {
  vi.stubGlobal("window", new EventTarget());
  const f = fixture("cached");
  await f.capture.start();
  window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
  expect(f.channel.exit).not.toHaveBeenCalled();
  expect(f.capture.emit("still-here", {})).toBe(true);
});

it("gives up a join that takes longer than 10 s with a retryable TIMEOUT", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.connect.mockReturnValueOnce(new Promise(() => {}));
  const starting = expect(f.capture.start()).rejects.toMatchObject({
    code: "TIMEOUT",
    retryable: true,
  });
  await vi.advanceTimersByTimeAsync(10_000);
  await starting;
  expect(f.open).not.toHaveBeenCalled();
});

it("spreads the first reconnect across the jitter window without changing the trajectory", async () => {
  vi.useFakeTimers();
  const fast = fixture("fast");
  const slow = fixture("slow");
  await Promise.all([fast.capture.start(), slow.capture.start()]);
  const random = vi.spyOn(Math, "random").mockReturnValue(0);
  try {
    fast.drop();
    await vi.advanceTimersByTimeAsync(0);
    random.mockReturnValue(0.999);
    slow.drop();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(600);
    expect(fast.connect).toHaveBeenCalledTimes(2);
    expect(slow.connect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(400);
    expect(slow.connect).toHaveBeenCalledTimes(2);
    expect(slow.capture.trajectoryId).toBe("slow");
  } finally {
    random.mockRestore();
  }
});

it("bounds failed reconnect attempts and retains the uncertainty of the original held batch", async () => {
  vi.useFakeTimers();
  const f = fixture("one-id");
  await f.capture.start();
  f.capture.emit("saved", {});
  await vi.advanceTimersByTimeAsync(0);
  expect(f.writes).toHaveLength(1);
  f.open.mockRejectedValue(lost());
  f.drop();
  const settlement = f.capture.start().catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(f.connect).toHaveBeenCalledTimes(8);
  await expect(settlement).resolves.toMatchObject({
    code: "PERSISTENCE_UNKNOWN",
    retryable: false,
  });
  expect(f.capture.trajectoryId).toBe("one-id");
  expect(f.batches).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(f.connect).toHaveBeenCalledTimes(8);
});

it("restores its reconnect budget after a stable connection even without product events", async () => {
  vi.useFakeTimers();
  const f = fixture("long-capture");
  await f.capture.start();
  for (let cycle = 0; cycle < 8; cycle++) {
    await vi.advanceTimersByTimeAsync(31_000);
    f.drop(cycle);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.connect).toHaveBeenCalledTimes(cycle + 2);
  }
});

it("a flapping connection reaches the reconnect limit even when each join acknowledges a write, then start() resumes", async () => {
  vi.useFakeTimers();
  const f = fixture("flapping");
  await f.capture.start();
  for (let cycle = 0; cycle < 8; cycle++) {
    f.capture.emit("saved", { cycle });
    await vi.advanceTimersByTimeAsync(0);
    f.ack(cycle);
    await vi.advanceTimersByTimeAsync(0);
    f.drop(cycle);
    await vi.advanceTimersByTimeAsync(10_000);
  }
  expect(f.connect).toHaveBeenCalledTimes(8);
  expect(f.capture.emit("offline", {})).toBe(false);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(f.connect).toHaveBeenCalledTimes(8);
  await expect(f.capture.start()).resolves.toEqual({ status: "started", trajectoryId: "flapping" });
  expect(f.connect).toHaveBeenCalledTimes(9);
});

it("a finish pending when the reconnect budget runs out keeps rejoining until its deadline", async () => {
  vi.useFakeTimers();
  const random = vi.spyOn(Math, "random").mockReturnValue(0);
  try {
    const f = fixture("ending");
    await f.capture.start();
    f.open.mockRejectedValue(lost());
    f.drop();
    await vi.advanceTimersByTimeAsync(10_000);
    const ending = f.capture.finish();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(f.connect.mock.calls.length).toBeGreaterThan(8);
    f.open.mockResolvedValue(f.channel);
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(f.channel.finish).toHaveBeenCalledTimes(1));
    f.sealed.resolve();
    await expect(ending).resolves.toEqual({ status: "sealed", trajectoryId: "ending" });
  } finally {
    random.mockRestore();
  }
});
