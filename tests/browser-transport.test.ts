import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { gatewayError, openCaptureChannel } from "../packages/browser/src/transport";
import { FakeSocket } from "./support/fake-socket";

const topic = "trajectory:t1";
const grant = { joinToken: "one/use+", socketUrl: "wss://gateway.example/client", topic };
const batch = {
  batchId: "99999999-8888-4777-8666-555555555555",
  dropped: 1,
  events: [7, 9].map((seq) => ({
    type: "CUSTOM" as const,
    name: "click",
    timestamp: 100,
    value: { seq },
  })),
};
const signal = () => new AbortController().signal;

beforeEach(() => {
  FakeSocket.all = [];
  vi.stubGlobal("WebSocket", FakeSocket);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function reply(socket: FakeSocket, response: object, status = "ok") {
  const frame = socket.sent.at(-1);
  if (!frame) throw new Error("No frame to answer");
  socket.receive([frame[0], frame[1], frame[2], "phx_reply", { status, response }]);
}

async function opened() {
  const lost = vi.fn();
  const opening = openCaptureChannel(grant, signal(), lost);
  const socket = FakeSocket.all.at(-1) as FakeSocket;
  socket.open();
  reply(socket, {});
  return { socket, lost, channel: await opening };
}

it("joins with the one-use token, pushes a batch and seals on finish", async () => {
  const { socket, channel, lost } = await opened();
  expect(socket.url).toBe(
    "wss://gateway.example/client/websocket?join_token=one%2Fuse%2B&vsn=2.0.0",
  );
  expect(socket.sent).toEqual([["1", "1", topic, "phx_join", {}]]);
  const pushing = channel.events(batch, signal());
  expect(socket.sent.at(-1)).toEqual(["1", "2", topic, "events", batch]);
  reply(socket, { highestSeq: 9, accepted: 2, rejected: 0 });
  await expect(pushing).resolves.toEqual({ highestSeq: 9, accepted: 2, rejected: 0 });
  const finishing = channel.finish(signal());
  expect(socket.sent.at(-1)).toEqual(["1", "3", topic, "finish", {}]);
  reply(socket, { status: "sealed" });
  await expect(finishing).resolves.toBeUndefined();
  channel.close();
  expect(socket.closed).toBe(true);
  expect(lost).not.toHaveBeenCalled();
});

it("flushes batches for a closing page without a finish and without waiting", async () => {
  const { socket, channel } = await opened();
  const second = { ...batch, batchId: "b2", dropped: 0 };
  channel.flush([batch, second]);
  expect(socket.sent.slice(1).map((frame) => [frame[3], frame[4]])).toEqual([
    ["events", batch],
    ["events", second],
  ]);
});

it("reports a refused batch as INVALID_ARGUMENT and keeps the channel open", async () => {
  const { socket, channel, lost } = await opened();
  const pushing = channel.events(batch, signal());
  reply(socket, { reason: "batch_too_large" }, "error");
  await expect(pushing).rejects.toMatchObject({
    code: "INVALID_ARGUMENT",
    serverCode: "BATCH_TOO_LARGE",
    retryable: false,
  });
  expect(socket.closed).toBe(false);
  expect(lost).not.toHaveBeenCalled();
});

it("refuses an acknowledgment that does not match the batch", async () => {
  const { socket, channel } = await opened();
  const pushing = channel.events(batch, signal());
  reply(socket, { highestSeq: 99, accepted: 2, rejected: 0 });
  await expect(pushing).rejects.toMatchObject({ code: "INVALID_RESPONSE", retryable: true });
});

it("refuses a join with the gateway's reason, and tells a dropped socket from a reply", async () => {
  const opening = openCaptureChannel(grant, signal(), vi.fn());
  const socket = FakeSocket.all.at(-1) as FakeSocket;
  socket.open();
  socket.refuse("trajectory_closed");
  await expect(opening).rejects.toMatchObject({ code: "TRAJECTORY_CLOSED", retryable: false });

  const { socket: live, lost } = await opened();
  live.drop();
  expect(lost).toHaveBeenCalledWith(
    expect.objectContaining({ code: "NETWORK_ERROR", retryable: true }),
  );
});

it.each([
  ["trajectory_closed", "TRAJECTORY_CLOSED", false],
  ["storage_unavailable", "SERVER_ERROR", true],
  ["unauthorized", "UNAUTHORIZED", false],
  ["marketplace_license_required", "NOT_ENTITLED", false],
  ["api_key_authority_denied", "FORBIDDEN", false],
  ["something_new", "SERVER_ERROR", true],
])("maps gateway reason %s to %s", (reason, code, retryable) => {
  expect(gatewayError({ reason })).toMatchObject({ code, retryable });
});

it("closes a channel whose heartbeat goes unanswered", async () => {
  vi.useFakeTimers();
  const lost = vi.fn();
  const opening = openCaptureChannel(grant, signal(), lost);
  const socket = FakeSocket.all.at(-1) as FakeSocket;
  socket.open();
  reply(socket, {});
  await opening;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(socket.sent.at(-1)?.[3]).toBe("heartbeat");
  await vi.advanceTimersByTimeAsync(30_000);
  expect(lost).toHaveBeenCalledWith(expect.objectContaining({ code: "TIMEOUT" }));
});
