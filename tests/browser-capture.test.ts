import { createCaptureTokenSigner } from "@learning-sdk/core/internal";
import { createCapture, LearningError } from "learning-sdk/browser";
import { afterEach, expect, it, vi } from "vitest";
import type { CaptureBatch } from "../packages/browser/src/outbox";
import type {
  CaptureAck,
  CaptureChannel,
  Grant,
  OpenChannel,
} from "../packages/browser/src/transport";

const signer = createCaptureTokenSigner("project-key");
async function token(trajectoryId: string, joinToken = `join-${trajectoryId}`, user = "user") {
  return signer.sign({
    joinToken,
    socketUrl: "wss://gateway.example/client",
    trajectoryId,
    user: await signer.userDigest(user),
    issuedAt: Date.now(),
    expiresAt: Date.now() + 30_000,
  });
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

interface Connection {
  grant: Grant;
  channel: CaptureChannel;
  batches: CaptureBatch[];
  writes: ReturnType<typeof deferred<CaptureAck>>[];
  finish: ReturnType<typeof deferred<void>>;
  drop: (error?: LearningError) => void;
  ack: (index?: number) => void;
}

/** A gateway stand-in: every `open` makes a Connection the test drives. */
function gateway() {
  const connections: Connection[] = [];
  let refuse: LearningError | undefined;
  const open = vi.fn<OpenChannel>(async (grant, _signal, onClose) => {
    if (refuse) {
      const error = refuse;
      refuse = undefined;
      throw error;
    }
    const batches: CaptureBatch[] = [];
    const writes: ReturnType<typeof deferred<CaptureAck>>[] = [];
    const finish = deferred<void>();
    const channel: CaptureChannel = {
      events: vi.fn(async (batch: CaptureBatch) => {
        const write = deferred<CaptureAck>();
        batches.push(batch);
        writes.push(write);
        return write.promise;
      }),
      finish: vi.fn(() => finish.promise),
      flush: vi.fn(),
      close: vi.fn(),
    };
    connections.push({
      grant,
      channel,
      batches,
      writes,
      finish,
      drop: (error = new LearningError("NETWORK_ERROR", { retryable: true })) => onClose(error),
      ack: (index = writes.length - 1) => {
        const events = batches[index]?.events ?? [];
        writes[index]?.resolve({
          accepted: events.length,
          rejected: 0,
          highestSeq: events.at(-1)?.value.seq ?? null,
        });
      },
    });
    return channel;
  });
  return {
    open,
    connections,
    last: () => connections.at(-1) as Connection,
    refuseNext: (error: LearningError) => {
      refuse = error;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("connects with the token at once and sends each event as it is logged", async () => {
  const g = gateway();
  const capture = createCapture({ token: await token("t1") }, { open: g.open });
  expect(capture.status).toBe("connecting");
  expect(capture.log("early", { a: 1 })).toBe(true);
  await vi.waitFor(() => expect(g.connections).toHaveLength(1));
  expect(g.last().grant).toEqual({
    joinToken: "join-t1",
    socketUrl: "wss://gateway.example/client",
    topic: "trajectory:t1",
  });
  expect(capture.trajectoryId).toBe("t1");
  await vi.waitFor(() => expect(g.last().batches).toHaveLength(1));
  expect(capture.status).toBe("connected");
  expect(g.last().batches[0]?.events.map((event) => event.name)).toEqual(["early"]);
  // While one batch is in flight, new events wait and go together in the next.
  capture.log("b", 2);
  capture.log("c");
  g.last().ack();
  await vi.waitFor(() => expect(g.last().batches).toHaveLength(2));
  const [b, c] = g.last().batches[1]?.events ?? [];
  expect(b?.value).toMatchObject({ data: 2 });
  expect(c?.value).toMatchObject({});
  expect((c?.value.seq ?? 0) - (b?.value.seq ?? 0)).toBe(1);
});

it("rejects an invalid event without throwing and reports it", async () => {
  const g = gateway();
  const onError = vi.fn();
  const capture = createCapture({ token: await token("t1"), onError }, { open: g.open });
  expect(capture.log("", {})).toBe(false);
  expect(capture.log("x", { seq: 1 })).toBe(false);
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  expect(capture.log("x", cyclic)).toBe(false);
  expect(capture.log("x", { big: "a".repeat(20_000) })).toBe(false);
  expect(onError).toHaveBeenCalledTimes(4);
  for (const [error] of onError.mock.calls)
    expect(error).toMatchObject({ code: "INVALID_ARGUMENT" });
});

it("reconnects through the token function with the previous token, and resends the unacknowledged batch", async () => {
  vi.useFakeTimers();
  const g = gateway();
  const tokens: (string | undefined)[] = [];
  const first = await token("t1", "join-1");
  const second = await token("t1", "join-2");
  const source = vi.fn(async (previous: string | undefined) => {
    tokens.push(previous);
    return tokens.length === 1 ? first : second;
  });
  const capture = createCapture({ token: source }, { open: g.open, random: () => 0 });
  capture.log("a");
  await vi.waitFor(() => expect(g.last().batches).toHaveLength(1));
  const sent = g.last().batches[0];
  g.last().drop();
  await vi.waitFor(() => expect(capture.status).toBe("reconnecting"));
  await vi.advanceTimersByTimeAsync(1_000);
  await vi.waitFor(() => expect(g.connections).toHaveLength(2));
  expect(tokens).toEqual([undefined, first]);
  expect(g.last().grant.joinToken).toBe("join-2");
  await vi.waitFor(() => expect(g.last().batches).toHaveLength(1));
  // The same batch, same seq: the gateway drops a duplicate.
  expect(g.last().batches[0]).toEqual(sent);
});

it("keeps queued events out of another signed-in user's Trajectory on reconnect", async () => {
  vi.useFakeTimers();
  const g = gateway();
  const first = await token("t1", "join-a", "alice");
  const second = await token("t2", "join-b", "bob");
  const capture = createCapture(
    { token: async (previous) => (previous ? second : first) },
    { open: g.open, random: () => 0 },
  );
  capture.log("alice.inflight");
  await vi.waitFor(() => expect(g.last().batches).toHaveLength(1));
  capture.log("alice.buffered");
  g.last().drop();
  await vi.waitFor(() => expect(capture.status).toBe("reconnecting"));
  await vi.advanceTimersByTimeAsync(1_000);
  await vi.waitFor(() => expect(capture.status).toBe("connected"));
  expect(g.last().grant.joinToken).toBe("join-b");
  capture.log("bob.new");
  await vi.waitFor(() => expect(g.last().batches).toHaveLength(1));
  expect(g.last().batches[0]?.events.map((event) => event.name)).toEqual(["bob.new"]);
});

it("continues on a new Trajectory when the server closed the old one", async () => {
  const g = gateway();
  let n = 0;
  const source = async () => token(++n === 1 ? "t1" : "t2");
  const capture = createCapture({ token: source }, { open: g.open, random: () => 0 });
  capture.log("a");
  await vi.waitFor(() => expect(g.last().batches).toHaveLength(1));
  g.last().drop(new LearningError("TRAJECTORY_CLOSED"));
  capture.log("b");
  await vi.waitFor(() => expect(g.connections).toHaveLength(2), { timeout: 3_000 });
  expect(capture.trajectoryId).toBe("t2");
  await vi.waitFor(() => expect(g.last().batches).toHaveLength(1));
  // The unacknowledged batch may be stored in t1, so it is not sent to t2.
  expect(g.last().batches[0]?.events.map((event) => event.name)).toEqual(["b"]);
});

it("closes with TOKEN_EXPIRED when a string token's connection drops", async () => {
  const g = gateway();
  const onError = vi.fn();
  const capture = createCapture(
    { token: await token("t1"), onError },
    { open: g.open, random: () => 0 },
  );
  await vi.waitFor(() => expect(capture.status).toBe("connected"));
  g.last().drop();
  await vi.waitFor(() => expect(capture.status).toBe("closed"), { timeout: 3_000 });
  expect(onError).toHaveBeenLastCalledWith(expect.objectContaining({ code: "TOKEN_EXPIRED" }));
  expect(capture.log("late")).toBe(false);
});

it("stops on a refusal no new token can fix", async () => {
  const g = gateway();
  const onError = vi.fn();
  g.refuseNext(new LearningError("NOT_ENTITLED", { serverCode: "MARKETPLACE_LICENSE_REQUIRED" }));
  const capture = createCapture({ token: async () => token("t1"), onError }, { open: g.open });
  await vi.waitFor(() => expect(capture.status).toBe("closed"));
  expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: "NOT_ENTITLED" }));
});

it("drops the oldest events past the outbox cap and reports it once", async () => {
  const g = gateway();
  const onError = vi.fn();
  const pending = deferred<string>();
  const capture = createCapture({ token: () => pending.promise, onError }, { open: g.open });
  for (let i = 0; i < 105; i++) capture.log(`e${i}`);
  expect(onError).toHaveBeenCalledTimes(1);
  expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: "EVENTS_DROPPED" }));
  pending.resolve(await token("t1"));
  await vi.waitFor(() => expect(g.last().batches).toHaveLength(1));
  const batch = g.last().batches[0];
  expect(batch?.dropped).toBe(5);
  expect(batch?.events[0]?.name).toBe("e5");
});

it("counts a batch the gateway refused as dropped and keeps going", async () => {
  const g = gateway();
  const onError = vi.fn();
  const capture = createCapture({ token: await token("t1"), onError }, { open: g.open });
  capture.log("a");
  await vi.waitFor(() => expect(g.last().batches).toHaveLength(1));
  g.last().writes[0]?.reject(
    new LearningError("INVALID_ARGUMENT", { serverCode: "BATCH_TOO_LARGE" }),
  );
  await vi.waitFor(() => expect(onError).toHaveBeenCalled());
  capture.log("b");
  await vi.waitFor(() => expect(g.last().batches).toHaveLength(2));
  expect(g.last().batches[1]).toMatchObject({ dropped: 1 });
  expect(onError.mock.calls[0]?.[0]).toMatchObject({ code: "EVENTS_DROPPED" });
});

it("end() sends what is waiting, seals and closes; later logs are refused", async () => {
  const g = gateway();
  const capture = createCapture({ token: await token("t1") }, { open: g.open });
  capture.log("a");
  await vi.waitFor(() => expect(g.last().batches).toHaveLength(1));
  capture.end();
  expect(capture.log("late")).toBe(false);
  g.last().ack();
  await vi.waitFor(() => expect(g.last().channel.finish).toHaveBeenCalled());
  g.last().finish.resolve();
  await vi.waitFor(() => expect(capture.status).toBe("closed"));
});

it("hands everything waiting to the socket when the page goes away", async () => {
  const target = new EventTarget();
  vi.stubGlobal("window", target);
  const g = gateway();
  const capture = createCapture({ token: await token("t1") }, { open: g.open });
  capture.log("a");
  await vi.waitFor(() => expect(g.last().batches).toHaveLength(1));
  capture.log("b");
  const restored = Object.assign(new Event("pagehide"), { persisted: true });
  target.dispatchEvent(restored);
  expect(capture.status).toBe("connected");
  target.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: false }));
  expect(capture.status).toBe("closed");
  const flushed = vi.mocked(g.last().channel.flush).mock.calls[0]?.[0] ?? [];
  expect(flushed.flatMap((batch) => batch.events.map((event) => event.name))).toEqual(["a", "b"]);
  expect(g.last().channel.finish).not.toHaveBeenCalled();
});

it("does nothing without WebSocket, and says why", async () => {
  vi.stubGlobal("WebSocket", undefined);
  const onError = vi.fn();
  const capture = createCapture({ token: "v1.x.y", onError });
  expect(capture.status).toBe("closed");
  await vi.waitFor(() =>
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: "INVALID_CONFIG" })),
  );
});
