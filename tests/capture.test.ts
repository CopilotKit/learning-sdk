import { afterEach, expect, it, vi } from "vitest";
import { createCapture } from "../src/capture/client";
import {
  type CaptureAck,
  type CaptureBatch,
  type CaptureChannel,
  CaptureTransportError,
  GatewayRefusal,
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

function fixture(id?: string, supportsFinish = true) {
  const batches: CaptureBatch[] = [];
  const writes: ReturnType<typeof deferred<CaptureAck>>[] = [];
  const sealed = deferred<void>();
  const channel: CaptureChannel = {
    supportsFinish,
    events: vi.fn((batch) => {
      const write = deferred<CaptureAck>();
      batches.push(batch);
      writes.push(write);
      return write.promise;
    }),
    finish: vi.fn(() => sealed.promise),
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
  return { capture, connect, grant, open, channel, batches, writes, sealed, ack };
}

afterEach(() => vi.useRealTimers());

it("shares concurrent starts, closes ingress synchronously and seals only after both ACKs", async () => {
  const f = fixture("chosen");
  const [a, b] = await Promise.all([f.capture.start(), f.capture.start()]);
  expect(a).toEqual({ status: "started", trajectoryId: "chosen" });
  expect(a).toEqual(b);
  expect(f.connect).toHaveBeenCalledTimes(1);
  expect(f.capture.emit("a", { x: 1 })).toBe(true);
  await vi.waitFor(() => expect(f.writes).toHaveLength(1));
  const payload = { seq: "developer", message: "before" };
  expect(f.capture.emit("b", payload)).toBe(true);
  payload.message = "after";
  const finish = f.capture.finish();
  f.capture.stop();
  expect(f.capture.emit("late", {})).toBe(false);
  expect(f.channel.finish).not.toHaveBeenCalled();
  f.ack(0);
  await vi.waitFor(() => expect(f.writes).toHaveLength(2));
  expect(at(at(f.batches, 1).events, 0)).toMatchObject({
    type: "CUSTOM",
    name: "b",
    value: { data: { seq: "developer", message: "before" } },
  });
  expect(at(f.batches, 0).batchId).not.toBe(at(f.batches, 1).batchId);
  f.ack(1, 1);
  await vi.waitFor(() => expect(f.channel.finish).toHaveBeenCalledTimes(1));
  f.sealed.resolve();
  await expect(finish).resolves.toEqual({ status: "sealed", trajectoryId: "chosen" });
  await expect(f.capture.finish()).resolves.toEqual({ status: "sealed", trajectoryId: "chosen" });
  expect(f.channel.close).toHaveBeenCalledTimes(1);
});

it("retries an ambiguous write once with identical bytes and identity on the joined channel", async () => {
  const f = fixture();
  await f.capture.start();
  f.capture.emit("final", { done: true });
  const ending = f.capture.finish();
  await vi.waitFor(() => expect(f.writes).toHaveLength(1));
  at(f.writes, 0).reject(new CaptureTransportError("PERSISTENCE_UNKNOWN", true));
  await vi.waitFor(() => expect(f.writes).toHaveLength(2));
  expect(f.batches[1]).toEqual(f.batches[0]);
  at(f.writes, 1).reject(new CaptureTransportError("PERSISTENCE_UNKNOWN", true));
  await expect(ending).rejects.toMatchObject({ code: "PERSISTENCE_UNKNOWN" });
  expect(f.channel.finish).not.toHaveBeenCalled();
});

it("never seals on unauthorized writes or flushes the queued private tail", async () => {
  const f = fixture();
  await f.capture.start();
  f.capture.emit("first", {});
  f.capture.emit("private", {});
  const finish = f.capture.finish();
  await vi.waitFor(() => expect(f.writes).toHaveLength(1));
  at(f.writes, 0).reject(new CaptureTransportError("UNAUTHORIZED", false));
  await expect(finish).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  expect(f.channel.finish).not.toHaveBeenCalled();
  expect(f.batches).toHaveLength(1);
});

it("resumes short interruptions on the same ID and rolls a generated ID only on a definitive closure", async () => {
  const f = fixture();
  const { trajectoryId } = await f.capture.start();
  f.capture.disconnect();
  expect(f.capture.emit("offline", {})).toBe(false);
  expect((await f.capture.start()).trajectoryId).toBe(trajectoryId);
  await vi.waitFor(() => expect(f.writes).toHaveLength(1));
  expect(f.batches[0]).toMatchObject({ events: [], dropped: 1 });
  f.ack(0);
  await Promise.resolve();
  f.capture.disconnect();
  f.capture.emit("old.offline", {});
  f.open.mockRejectedValueOnce(new CaptureTransportError("TRAJECTORY_CLOSED", false));
  const next = await f.capture.start();
  expect(next.trajectoryId).not.toEqual(trajectoryId);
  expect(f.capture.trajectoryId).toBe(next.trajectoryId);
  f.capture.emit("new", {});
  await vi.waitFor(() => expect(f.writes).toHaveLength(2));
  expect(f.batches[1]).toMatchObject({ events: [{ name: "new" }], dropped: 0 });
  f.capture.disconnect();
});

it.each(["TRAJECTORY_CLOSED", "CONNECTION_REFUSED"])(
  "preserves caller IDs and surfaces %s",
  async (code) => {
    const f = fixture("caller");
    f.open.mockRejectedValueOnce(new CaptureTransportError(code, false));
    await expect(f.capture.start()).rejects.toMatchObject({ code });
    expect(f.connect).toHaveBeenCalledTimes(1);
  },
);

it("drains a legacy channel and reports local stop", async () => {
  const f = fixture("legacy", false);
  await f.capture.start();
  expect(f.capture.emit("x".repeat(201), {})).toBe(false);
  f.capture.stop();
  await vi.waitFor(() => expect(f.writes).toHaveLength(1));
  expect(f.batches[0]).toMatchObject({ events: [], dropped: 1 });
  f.ack(0);
  await expect(f.capture.finish()).resolves.toEqual({ status: "stopped", trajectoryId: "legacy" });
  expect(f.channel.finish).not.toHaveBeenCalled();
});

it("bounds the tail, accounts oversized UTF-8 events once, and isolates discarded events", async () => {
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

it("disconnecting while an ACK is unknown resends the identical batch on the same ID, then seals", async () => {
  const f = fixture("owner");
  await f.capture.start();
  f.capture.emit("private", {});
  await vi.waitFor(() => expect(f.writes).toHaveLength(1));
  f.capture.disconnect();
  await f.capture.start();
  const finish = f.capture.finish();
  await vi.waitFor(() => expect(f.writes).toHaveLength(2));
  expect(f.batches[1]).toEqual(f.batches[0]);
  f.ack(1);
  await vi.waitFor(() => expect(f.channel.finish).toHaveBeenCalledTimes(1));
  f.sealed.resolve();
  await expect(finish).resolves.toEqual({ status: "sealed", trajectoryId: "owner" });
});

it("a lost connection keeps the queued tail and sends it after the held batch with continuing seqs", async () => {
  vi.useFakeTimers();
  const f = fixture("tail");
  await f.capture.start();
  f.capture.emit("first", {});
  await vi.waitFor(() => expect(f.writes).toHaveLength(1));
  f.capture.emit("second", {});
  at(f.writes, 0).reject(new CaptureTransportError("CONNECTION_LOST", true));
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

it("a held batch never moves to a generated replacement after the grace period", async () => {
  const f = fixture();
  const { trajectoryId } = await f.capture.start();
  f.capture.emit("old", {});
  await vi.waitFor(() => expect(f.writes).toHaveLength(1));
  f.capture.disconnect();
  f.open.mockRejectedValueOnce(new CaptureTransportError("TRAJECTORY_CLOSED", false));
  const next = await f.capture.start();
  expect(next.trajectoryId).not.toEqual(trajectoryId);
  f.capture.emit("new", {});
  await vi.waitFor(() => expect(f.writes).toHaveLength(2));
  expect(f.batches[1]).toMatchObject({ events: [{ name: "new" }], dropped: 0 });
  expect(at(f.batches, 1).batchId).not.toEqual(at(f.batches, 0).batchId);
});

it("local disconnect interrupts an uncooperative grant and ignores its late resolution", async () => {
  const f = fixture();
  const pending = deferred<typeof f.grant>();
  f.connect.mockReturnValueOnce(pending.promise);
  const starting = f.capture.start();
  f.capture.disconnect();
  await expect(starting).rejects.toMatchObject({ code: "DISCONNECTED" });
  pending.resolve(f.grant);
  await new Promise((r) => setTimeout(r, 0));
  expect(f.open).not.toHaveBeenCalled();
});

it("binds collector batches to one join, replaces ingress seq, preserves time and independent losses", async () => {
  const f = fixture();
  await f.capture.start();
  const ingest = f.capture.createEventSink();
  ingest({
    events: [
      {
        type: "CUSTOM",
        name: "thread.linked",
        timestamp: 1700000000000,
        value: { threadId: "thread", seq: 1 },
      },
    ],
    dropped: 5,
  });
  await vi.waitFor(() => expect(f.batches).toHaveLength(1));
  expect(f.batches[0]).toMatchObject({
    dropped: 5,
    events: [{ timestamp: 1700000000000, value: { threadId: "thread" } }],
  });
  expect(at(at(f.batches, 0).events, 0).value.seq).not.toBe(1);
  f.ack(0);
  await new Promise((r) => setTimeout(r, 0));
  f.capture.disconnect();
  ingest({
    events: [{ type: "CUSTOM", name: "stale", timestamp: 1700000000001, value: {} }],
    dropped: 4,
  });
  await f.capture.start();
  f.capture.createEventSink()({ events: [], dropped: 2 });
  const finish = f.capture.finish();
  await vi.waitFor(() => expect(f.batches).toHaveLength(2));
  expect(f.batches[1]).toMatchObject({ dropped: 5, events: [] });
  f.ack(1);
  await vi.waitFor(() => expect(f.batches).toHaveLength(3));
  expect(f.batches[2]).toMatchObject({ dropped: 2, events: [] });
  f.ack(2);
  f.sealed.resolve();
  await finish;
});

it("fresh grants on automatic reconnect can recover a known entitlement rollback, counting withheld payload once", async () => {
  vi.useFakeTimers();
  const f = fixture("owned");
  await f.capture.start();
  const rejoined = vi.fn();
  const unwatch = f.capture.onJoined(rejoined);
  f.capture.emit("private", {});
  f.capture.emit("tail", {});
  at(f.writes, 0).reject(new CaptureTransportError("ENTITLEMENT_UNAVAILABLE", true));
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.connect).toHaveBeenCalledTimes(2);
  expect(rejoined.mock.calls).toEqual([["owned"], ["owned"]]);
  expect(f.batches[1]).toMatchObject({ events: [], dropped: 2 });
  unwatch();
  f.capture.disconnect();
});

it("a lease-fenced write stored nothing, so the same ID reconnects and still seals explicitly", async () => {
  vi.useFakeTimers();
  const f = fixture("fenced");
  await f.capture.start();
  f.capture.emit("refused", {});
  at(f.writes, 0).reject(new GatewayRefusal("CONNECTION_LOST", true));
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.connect).toHaveBeenCalledTimes(2);
  const finish = f.capture.finish();
  await vi.waitFor(() => expect(f.writes).toHaveLength(2));
  expect(f.batches[1]).toMatchObject({ events: [], dropped: 1 });
  f.ack(1);
  await vi.waitFor(() => expect(f.channel.finish).toHaveBeenCalledTimes(1));
  f.sealed.resolve();
  await expect(finish).resolves.toEqual({ status: "sealed", trajectoryId: "fenced" });
});

it("a dropped socket during a write is not a gateway refusal, so the rejoin resends it before sealing", async () => {
  vi.useFakeTimers();
  const f = fixture("dropped");
  await f.capture.start();
  f.capture.emit("maybe-stored", {});
  at(f.writes, 0).reject(new CaptureTransportError("CONNECTION_LOST", true));
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.connect).toHaveBeenCalledTimes(2);
  expect(f.batches[1]).toEqual(f.batches[0]);
  const finish = f.capture.finish();
  f.ack(1);
  await vi.waitFor(() => expect(f.channel.finish).toHaveBeenCalledTimes(1));
  f.sealed.resolve();
  await expect(finish).resolves.toEqual({ status: "sealed", trajectoryId: "dropped" });
});

it("scope expiry during a pending write cannot prove a rollback, so the rejoin resends the batch", async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.capture.start();
  f.capture.emit("private", {});
  const onClose = at(f.open.mock.calls, 0)[3];
  onClose(new CaptureTransportError("ENTITLEMENT_UNAVAILABLE", true));
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.batches).toHaveLength(2);
  expect(f.batches[1]).toEqual(f.batches[0]);
});

it("never carries a late collector callback or its loss counts into a replacement trajectory", async () => {
  const f = fixture();
  await f.capture.start();
  const oldSink = f.capture.createEventSink();
  f.capture.disconnect();
  f.open.mockRejectedValueOnce(new CaptureTransportError("TRAJECTORY_CLOSED"));
  await f.capture.start();
  oldSink({ events: [{ type: "CUSTOM", name: "private", value: {}, timestamp: 1 }], dropped: 4 });
  const finish = f.capture.finish();
  expect(f.writes).toHaveLength(0);
  f.sealed.resolve();
  await finish;
});

it("repeated closed responses stop after one generated replacement", async () => {
  const f = fixture();
  f.open.mockRejectedValue(new CaptureTransportError("TRAJECTORY_CLOSED"));
  await expect(f.capture.start()).rejects.toMatchObject({ code: "TRAJECTORY_CLOSED" });
  expect(f.connect).toHaveBeenCalledTimes(2);
});

it("rejects a collector's declared foreign trajectory including drop-only batches", async () => {
  const f = fixture("current");
  await f.capture.start();
  const sink = f.capture.createEventSink();
  const foreign = {
    trajectoryId: "other",
    events: [{ type: "CUSTOM" as const, name: "secret", value: {}, timestamp: 1 }],
    dropped: 2,
  };
  sink(foreign);
  sink({ ...foreign, events: [] });
  expect(f.batches).toHaveLength(0);
  f.capture.disconnect();
});

it("preserves uncertain persistence if the retry receives an explicit entitlement refusal", async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.capture.start();
  f.capture.emit("first", {});
  at(f.writes, 0).reject(new CaptureTransportError("STORAGE_UNAVAILABLE", true));
  await vi.advanceTimersByTimeAsync(0);
  at(f.writes, 1).reject(new CaptureTransportError("ENTITLEMENT_UNAVAILABLE", true));
  await vi.advanceTimersByTimeAsync(2000);
  // The rejoin resends the batch. A refusal of that resend says nothing about the first
  // attempt, which may have reached Redis.
  expect(f.batches).toHaveLength(3);
  expect(f.batches[2]).toEqual(f.batches[0]);
  at(f.writes, 2).reject(new CaptureTransportError("ENTITLEMENT_UNAVAILABLE", true));
  await vi.advanceTimersByTimeAsync(0);
  // finish() waits for the rejoin, which cannot make the first attempt known.
  const finish = f.capture.finish();
  const settled = expect(finish).rejects.toMatchObject({ code: "PERSISTENCE_UNKNOWN" });
  await vi.advanceTimersByTimeAsync(5000);
  // The rejoin reports the refused batch as a loss before the drain can end.
  expect(f.batches[3]).toMatchObject({ events: [], dropped: 1 });
  f.ack(3);
  await settled;
  expect(f.channel.finish).not.toHaveBeenCalled();
});

it("retries finish while a stale peer still holds the ID, then seals", async () => {
  vi.useFakeTimers();
  const f = fixture("stale-peer");
  await f.capture.start();
  vi.mocked(f.channel.finish)
    .mockRejectedValueOnce(new GatewayRefusal("TRAJECTORY_IN_USE"))
    .mockRejectedValueOnce(new GatewayRefusal("TRAJECTORY_IN_USE"));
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
  vi.mocked(f.channel.finish).mockRejectedValue(new GatewayRefusal("TRAJECTORY_IN_USE"));
  const finish = f.capture.finish();
  const settled = expect(finish).rejects.toMatchObject({ code: "TRAJECTORY_IN_USE" });
  await vi.advanceTimersByTimeAsync(120_000);
  await settled;
  const calls = vi.mocked(f.channel.finish).mock.calls.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.channel.finish).toHaveBeenCalledTimes(calls);
});

it("surfaces missing seal receipt and keeps that result on repeated finish", async () => {
  const f = fixture("id");
  await f.capture.start();
  const finish = f.capture.finish();
  f.sealed.reject(new CaptureTransportError("SEAL_UNCONFIRMED"));
  await expect(finish).rejects.toMatchObject({ code: "SEAL_UNCONFIRMED" });
  await expect(f.capture.finish()).rejects.toMatchObject({ code: "SEAL_UNCONFIRMED" });
  expect(f.channel.finish).toHaveBeenCalledTimes(1);
  expect(f.channel.close).toHaveBeenCalledTimes(1);
});

it("never interprets an unclassified grant refusal as proof a generated capture is sealed", async () => {
  const f = fixture();
  const id = f.capture.trajectoryId;
  f.open.mockRejectedValueOnce(new CaptureTransportError("GRANT_REFUSED"));
  await expect(f.capture.start()).rejects.toMatchObject({ code: "GRANT_REFUSED" });
  expect(f.connect).toHaveBeenCalledTimes(1);
  expect(f.capture.trajectoryId).toBe(id);
});

it("allows a join subscriber to emit synchronously and observe the actual admission result", async () => {
  const f = fixture();
  const observed: boolean[] = [];
  const unsubscribe = f.capture.onJoined(() => {
    observed.push(f.capture.emit("joined", {}));
  });
  await f.capture.start();
  expect(observed).toEqual([true]);
  expect(f.batches[0]?.events[0]?.name).toBe("joined");
  unsubscribe();
  f.capture.disconnect();
});

it("splits a purchase collector flush by wire bytes and preserves the final outcome through both ACKs", async () => {
  const f = fixture("purchase");
  await f.capture.start();
  // Synthetic product events span two wire batches. Preserve each byte size to cover
  // the boundary where the final outcome would otherwise be lost.
  const sizes = [
    182, 191, 355, 310, 962, 301, 379, 311, 449, 1071, 325, 277, 253, 277, 895, 861, 4939, 480, 311,
    276, 253, 263, 894, 862, 4939, 480, 345, 253, 861, 4939, 480, 5001, 8960, 326, 255, 863, 4939,
    480, 325, 5093, 1668, 864, 1505, 329, 4927, 4964, 1248, 300, 373, 999,
  ];
  expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(71_393);
  const events = sizes.map((size, i) => {
    const name = i === 48 ? "order.attempt.ended" : i === 46 ? "order.domain.result" : "network";
    const event = {
      type: "CUSTOM" as const,
      timestamp: 1700000000000 + i,
      name,
      value: { seq: i + 1, outcome: i === 48 ? "completed" : undefined, body: "" },
    };
    event.value.body = "x".repeat(size - JSON.stringify(event).length);
    return event;
  });
  f.capture.createEventSink()({ trajectoryId: "purchase", events, dropped: 2 });
  const finish = f.capture.finish();
  await vi.waitFor(() => expect(f.batches).toHaveLength(1));
  expect(f.channel.finish).not.toHaveBeenCalled();
  f.ack(0);
  await vi.waitFor(() => expect(f.batches).toHaveLength(2));
  expect(f.channel.finish).not.toHaveBeenCalled();
  expect(f.batches.flatMap((b) => b.events).map((e) => e.timestamp)).toEqual(
    events.map((e) => e.timestamp),
  );
  expect(f.batches[1]?.events.at(-2)).toMatchObject({
    name: "order.attempt.ended",
    value: { outcome: "completed" },
  });
  expect(f.batches.map((b) => b.dropped)).toEqual([2, 0]);
  expect(new Set(f.batches.map((b) => b.batchId)).size).toBe(2);
  for (const batch of f.batches)
    expect(new TextEncoder().encode(JSON.stringify(batch)).length).toBeLessThanOrEqual(65_536);
  f.ack(1);
  f.sealed.resolve();
  await expect(finish).resolves.toMatchObject({ status: "sealed" });
});

it("splits a long source batch on the event-count limit and counts only invalid events or actual backlog overflow", async () => {
  const f = fixture();
  await f.capture.start();
  const valid = Array.from({ length: 100 }, (_, i) => ({
    type: "CUSTOM" as const,
    name: "click",
    timestamp: 1 + i,
    value: { i },
  }));
  const oversized = {
    type: "CUSTOM" as const,
    name: "network",
    timestamp: 1,
    value: { body: "a".repeat(16_384) },
  };
  f.capture.createEventSink()({ events: [oversized, ...valid], dropped: 2 });
  const finish = f.capture.finish();
  await vi.waitFor(() => expect(f.batches).toHaveLength(1));
  expect(f.batches[0]).toMatchObject({ dropped: 3 });
  f.ack(0);
  await vi.waitFor(() => expect(f.batches).toHaveLength(2));
  expect(f.batches.map((b) => b.events.length)).toEqual([50, 50]);
  expect(f.batches[1]?.dropped).toBe(0);
  f.ack(1);
  f.sealed.resolve();
  await finish;
});

it("discards every unsent split after scope refusal, accounting all events on a same-ID fresh grant", async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.capture.start();
  const events = Array.from({ length: 30 }, (_, i) => ({
    type: "CUSTOM" as const,
    name: "private",
    timestamp: 1 + i,
    value: { body: "a".repeat(9000) },
  }));
  f.capture.createEventSink()({ events, dropped: 3 });
  at(f.writes, 0).reject(new CaptureTransportError("ENTITLEMENT_UNAVAILABLE", true));
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.batches).toHaveLength(2);
  expect(at(f.batches, 1)).toMatchObject({ events: [], dropped: 33 });
  f.capture.disconnect();
});

it("a finish during automatic recovery waits for the rejoin and then seals", async () => {
  vi.useFakeTimers();
  const f = fixture("recovering");
  await f.capture.start();
  const onClose = at(f.open.mock.calls, 0)[3];
  onClose(new CaptureTransportError("CONNECTION_LOST", true));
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
  f.open.mockRejectedValue(new CaptureTransportError("CONNECTION_LOST", true));
  const onClose = at(f.open.mock.calls, 0)[3];
  onClose(new CaptureTransportError("CONNECTION_LOST", true));
  const finish = f.capture.finish();
  const outcome = vi.fn();
  finish.catch(outcome);
  await vi.advanceTimersByTimeAsync(29_000);
  expect(outcome).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(finish).rejects.toMatchObject({ code: "PERSISTENCE_UNKNOWN" });
  expect(f.channel.finish).not.toHaveBeenCalled();
});

it("leaving the page sends the queued events and the finish without waiting for replies", async () => {
  vi.stubGlobal("window", new EventTarget());
  try {
    const f = fixture("leaving");
    await f.capture.start();
    f.capture.emit("first", {});
    await vi.waitFor(() => expect(f.writes).toHaveLength(1));
    f.capture.emit("last", {});
    window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: false }));
    expect(f.batches).toHaveLength(2);
    expect(f.batches[1]).toMatchObject({ events: [{ name: "last" }] });
    expect(f.channel.finish).toHaveBeenCalledTimes(1);
    expect(f.capture.emit("after", {})).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("a page kept in the back/forward cache keeps capturing the same Trajectory", async () => {
  vi.stubGlobal("window", new EventTarget());
  try {
    const f = fixture("cached");
    await f.capture.start();
    window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
    expect(f.channel.finish).not.toHaveBeenCalled();
    expect(f.capture.emit("still-here", {})).toBe(true);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("spreads the first reconnect across the jitter window without changing the trajectory", async () => {
  vi.useFakeTimers();
  const fast = fixture("fast");
  const slow = fixture("slow");
  await Promise.all([fast.capture.start(), slow.capture.start()]);
  const lost = new CaptureTransportError("CONNECTION_LOST", true);
  const random = vi.spyOn(Math, "random").mockReturnValue(0);
  try {
    at(fast.open.mock.calls, 0)[3](lost);
    random.mockReturnValue(0.999);
    at(slow.open.mock.calls, 0)[3](lost);
    await vi.advanceTimersByTimeAsync(600);
    expect(fast.connect).toHaveBeenCalledTimes(2);
    expect(slow.connect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(400);
    expect(slow.connect).toHaveBeenCalledTimes(2);
    expect((await slow.capture.start()).trajectoryId).toBe("slow");
  } finally {
    random.mockRestore();
    fast.capture.disconnect();
    slow.capture.disconnect();
  }
});

it("bounds failed reconnect attempts and retains the uncertainty of the original held batch", async () => {
  vi.useFakeTimers();
  const f = fixture("one-id");
  await f.capture.start();
  f.capture.emit("saved", {});
  await vi.advanceTimersByTimeAsync(0);
  expect(f.writes).toHaveLength(1);
  const lost = new CaptureTransportError("CONNECTION_LOST", true);
  f.open.mockRejectedValue(lost);
  at(f.open.mock.calls, 0)[3](lost);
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
  const lost = new CaptureTransportError("CONNECTION_LOST", true);
  for (let cycle = 0; cycle < 8; cycle++) {
    await vi.advanceTimersByTimeAsync(31_000);
    at(f.open.mock.calls, cycle)[3](lost);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.connect).toHaveBeenCalledTimes(cycle + 2);
    expect(f.capture.trajectoryId).toBe("long-capture");
  }
  f.capture.disconnect();
});

it("a flapping connection reaches the reconnect limit even when each join acknowledges a write", async () => {
  vi.useFakeTimers();
  const f = fixture("flapping");
  await f.capture.start();
  const lost = new CaptureTransportError("CONNECTION_LOST", true);
  for (let cycle = 0; cycle < 8; cycle++) {
    f.capture.emit("saved", { cycle });
    await vi.advanceTimersByTimeAsync(0);
    f.ack(cycle);
    await vi.advanceTimersByTimeAsync(0);
    at(f.open.mock.calls, cycle)[3](lost);
    await vi.advanceTimersByTimeAsync(10_000);
  }
  expect(f.connect).toHaveBeenCalledTimes(8);
  expect(f.capture.emit("offline", {})).toBe(false);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(f.connect).toHaveBeenCalledTimes(8);
  // A caller's start() resumes the same trajectory with a fresh budget.
  await expect(f.capture.start()).resolves.toEqual({
    status: "started",
    trajectoryId: "flapping",
  });
  expect(f.connect).toHaveBeenCalledTimes(9);
  f.capture.disconnect();
});

it("a finish pending when the reconnect budget runs out keeps rejoining until its deadline", async () => {
  vi.useFakeTimers();
  const random = vi.spyOn(Math, "random").mockReturnValue(0);
  try {
    const f = fixture("ending");
    await f.capture.start();
    const lost = new CaptureTransportError("CONNECTION_LOST", true);
    f.open.mockRejectedValue(lost);
    at(f.open.mock.calls, 0)[3](lost);
    await vi.advanceTimersByTimeAsync(10_000);
    const ending = f.capture.finish();
    // The shortest schedule spends its seven attempts by 22.5 s; the finish waits until 40 s.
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
