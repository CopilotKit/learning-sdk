import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fetchCaptureGrant, GatewayRefusal, openCaptureChannel } from "../src/capture/transport";
import { sdkHeader } from "../src/sdk-header";
import { FakeSocket } from "./support/fake-socket";

const id = "11111111-2222-4333-8444-555555555555";
const topic = `trajectory:${id}`;
const grant = {
  joinToken: "one/use+",
  realtime: { clientUrl: "wss://gateway.example/client", topic },
};
const runtime = { runtimeUrl: "https://runtime.example/api/copilotkit" };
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
const ack = { highestSeq: 9, accepted: 2, rejected: 0 };
const signal = () => new AbortController().signal;
beforeEach(() => {
  FakeSocket.all = [];
  vi.stubGlobal("WebSocket", FakeSocket);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function start(abort = new AbortController()) {
  const lost = vi.fn();
  const opening = openCaptureChannel(grant, id, abort.signal, lost);
  const socket = FakeSocket.all.at(-1);
  if (!socket) throw new Error("No capture socket");
  return { opening, socket, lost, abort };
}

function reply(socket: FakeSocket, response: object, status = "ok") {
  const frame = socket.sent.at(-1);
  if (!frame) throw new Error("No frame to acknowledge");
  socket.receive([frame[0], frame[1], frame[2], "phx_reply", { status, response }]);
}

async function opened(supportsFinish = true) {
  const connection = start();
  connection.socket.open();
  reply(connection.socket, { supportsFinish });
  return { ...connection, channel: await connection.opening };
}

it("requests grants via Runtime REST and single endpoints with scoped credentials and no redirect", async () => {
  const fetch = vi.fn(async () => Response.json(grant));
  vi.stubGlobal("fetch", fetch);
  const options = { ...runtime, credentials: "include" as const, headers: { "X-App": "known" } };
  await expect(fetchCaptureGrant(options, id, signal())).resolves.toEqual(grant);
  expect(fetch).toHaveBeenCalledWith(
    `${runtime.runtimeUrl}/trajectory/${id}/connect`,
    expect.objectContaining({
      body: "{}",
      method: "POST",
      redirect: "error",
      credentials: "include",
    }),
  );
  const init = (fetch.mock.calls[0] as unknown[] | undefined)?.[1] as RequestInit | undefined;
  const headers = new Headers(init?.headers);
  expect(headers.get("x-app")).toBe("known");
  expect(headers.get("x-learning-sdk")).toBe(sdkHeader());
  await fetchCaptureGrant({ ...options, transport: "single" }, id, signal());
  expect(fetch).toHaveBeenLastCalledWith(
    runtime.runtimeUrl,
    expect.objectContaining({
      body: JSON.stringify({
        method: "trajectory/connect",
        params: { trajectoryId: id },
        body: {},
      }),
    }),
  );
});

it.each([
  [409, "TRAJECTORY_CLOSED", "TRAJECTORY_CLOSED", false],
  [409, "TRAJECTORY_APP_USER_CONFLICT", "TRAJECTORY_APP_USER_CONFLICT", false],
  [409, "CONNECTION_FAILED", "CONNECTION_FAILED", false],
  [502, "CONNECTION_FAILED", "CONNECTION_FAILED", true],
  [503, "ENTITLEMENT_UNAVAILABLE", "ENTITLEMENT_UNAVAILABLE", true],
  [400, "unsafe detail", "GRANT_REFUSED", false],
])(
  "classifies grant status %i and code %s without exposing the body",
  async (status, code, expected, retryable) => {
    vi.stubGlobal("fetch", async () =>
      Response.json({ code, message: "sensitive detail" }, { status: Number(status) }),
    );
    await expect(fetchCaptureGrant(runtime, id, signal())).rejects.toMatchObject({
      code: expected,
      retryable,
    });
  },
);

it.each([
  "http://gateway.example/client",
  "ws://gateway.example/client",
  "wss://user@gateway.example/client",
  "wss://gateway.example/client?x=1",
  "wss://gateway.example/client#part",
])("rejects unsafe gateway URL %s before opening a socket", async (clientUrl) => {
  await expect(
    openCaptureChannel({ ...grant, realtime: { topic, clientUrl } }, id, signal(), vi.fn()),
  ).rejects.toMatchObject({ code: "INVALID_GRANT" });
  expect(FakeSocket.all).toHaveLength(0);
});

it("validates scope and honors an explicitly pinned gateway origin", async () => {
  vi.stubGlobal("fetch", async () => Response.json(grant));
  await expect(
    fetchCaptureGrant({ ...runtime, gatewayOrigin: "wss://other.example" }, id, signal()),
  ).rejects.toMatchObject({ code: "INVALID_GRANT" });
  await expect(openCaptureChannel(grant, "another-id", signal(), vi.fn())).rejects.toMatchObject({
    code: "INVALID_GRANT",
  });
  expect(FakeSocket.all).toHaveLength(0);
});

it("matches Phoenix refs, topics, one-time token, stable batch and positive finish acknowledgment", async () => {
  const { socket, channel, lost } = await opened();
  expect(socket.url).toBe(
    "wss://gateway.example/client/websocket?join_token=one%2Fuse%2B&vsn=2.0.0",
  );
  expect(socket.sent).toEqual([["1", "1", topic, "phx_join", {}]]);
  expect(channel.supportsFinish).toBe(true);
  const pushing = channel.events(batch, signal());
  const sent = socket.sent.at(-1);
  if (!sent) throw new Error("Missing events frame");
  expect(sent).toEqual(["1", "2", topic, "events", batch]);
  socket.receive(["wrong", sent[1], topic, "phx_reply", { status: "error", response: {} }]);
  socket.receive(["1", sent[1], "other", "phx_reply", { status: "error", response: {} }]);
  reply(socket, ack);
  await expect(pushing).resolves.toEqual(ack);
  const finishing = channel.finish(signal());
  expect(socket.sent.at(-1)).toEqual(["1", "3", topic, "finish", {}]);
  reply(socket, { status: "sealed" });
  await expect(finishing).resolves.toBeUndefined();
  channel.close();
  expect(socket.closed).toBe(true);
  expect(lost).not.toHaveBeenCalled();
});

it("omits batchId and refuses finish on an older gateway", async () => {
  const { socket, channel } = await opened(false);
  const pushing = channel.events(batch, signal());
  expect(socket.sent.at(-1)?.[4]).toEqual({ events: batch.events, dropped: 1 });
  reply(socket, { highestSeq: 7, accepted: 1, rejected: 1 });
  await expect(pushing).resolves.toEqual({ highestSeq: 7, accepted: 1, rejected: 1 });
  await expect(channel.finish(signal())).rejects.toMatchObject({ code: "FINISH_UNSUPPORTED" });
  channel.close();
});

it.each([
  {},
  { highestSeq: 7, accepted: 2, rejected: 0 },
  { highestSeq: 9, accepted: 1, rejected: 0 },
  { highestSeq: 100, accepted: 1, rejected: 1 },
  { highestSeq: 9, accepted: 0, rejected: 2 },
])("rejects inconsistent acknowledgments %#", async (answer) => {
  const { socket, channel } = await opened();
  const pushing = channel.events(batch, signal());
  reply(socket, answer);
  await expect(pushing).rejects.toMatchObject({ code: "PERSISTENCE_UNKNOWN" });
  channel.close();
});

it("requires a sealed finish reply and accepts one outstanding application request", async () => {
  const { socket, channel } = await opened();
  const finishing = channel.finish(signal());
  await expect(channel.events(batch, signal())).rejects.toMatchObject({
    code: "REQUEST_IN_FLIGHT",
  });
  reply(socket, {});
  await expect(finishing).rejects.toMatchObject({ code: "PERSISTENCE_UNKNOWN" });
  channel.close();
});

it("distinguishes closed and in-use errors from transient gateway failures", async () => {
  const { socket, opening, lost } = start();
  socket.open();
  socket.refuse("trajectory_closed");
  await expect(opening).rejects.toMatchObject({ code: "TRAJECTORY_CLOSED", retryable: false });
  expect(lost).not.toHaveBeenCalled();
  expect(socket.closed).toBe(true);
  const joined = await opened();
  const finishing = joined.channel.finish(signal());
  reply(joined.socket, { reason: "trajectory_in_use" }, "error");
  await expect(finishing).rejects.toMatchObject({ code: "TRAJECTORY_IN_USE", retryable: false });
  const pushing = joined.channel.events(batch, signal());
  reply(joined.socket, { reason: "storage_unavailable", retryable: true }, "error");
  await expect(pushing).rejects.toMatchObject({ code: "STORAGE_UNAVAILABLE", retryable: true });
  joined.channel.close();
});

it.each(["phx_error", "phx_close", "expired"])(
  "settles all callers and retires the socket on %s",
  async (event) => {
    const { socket, channel, lost } = await opened();
    const pending = channel.finish(signal());
    socket.push(topic, event, { reason: "trajectories_not_enabled" });
    await expect(pending).rejects.toBeInstanceOf(Error);
    expect(socket.closed).toBe(true);
    expect(lost).toHaveBeenCalledTimes(1);
    channel.close();
    socket.drop();
    expect(lost).toHaveBeenCalledTimes(1);
  },
);

it("cleans up a canceled handshake and an aborted request", async () => {
  const { opening, socket, abort, lost } = start();
  abort.abort();
  await expect(opening).rejects.toMatchObject({ code: "ABORTED" });
  expect(socket.closed).toBe(true);
  expect(lost).not.toHaveBeenCalled();
  const joined = await opened();
  const request = new AbortController();
  const pending = joined.channel.finish(request.signal);
  request.abort();
  await expect(pending).rejects.toMatchObject({ code: "ABORTED" });
  expect(joined.socket.closed).toBe(true);
});

it("times out both a never-opened connection and an unanswered request", async () => {
  vi.useFakeTimers();
  const { opening, socket } = start();
  vi.advanceTimersByTime(20_000);
  await expect(opening).rejects.toMatchObject({ code: "TIMEOUT", retryable: true });
  expect(socket.closed).toBe(true);
  const joined = await opened();
  const pending = joined.channel.finish(signal());
  vi.advanceTimersByTime(20_000);
  await expect(pending).rejects.toMatchObject({ code: "TIMEOUT", retryable: true });
  expect(joined.socket.closed).toBe(true);
});

it("detects a missing heartbeat and ignores a reply to a different ref", async () => {
  vi.useFakeTimers();
  const { socket, lost } = await opened();
  vi.advanceTimersByTime(30_000);
  expect(socket.sent.at(-1)?.slice(0, 4)).toEqual([null, "2", "phoenix", "heartbeat"]);
  reply(socket, {});
  vi.advanceTimersByTime(30_000);
  expect(socket.closed).toBe(false);
  socket.receive([null, "2", "phoenix", "phx_reply", { status: "ok", response: {} }]);
  vi.advanceTimersByTime(30_000);
  expect(socket.closed).toBe(true);
  expect(lost).toHaveBeenCalledTimes(1);
});

it("requests a fresh connection when the gateway loses its capture lease", async () => {
  const { socket, channel } = await opened();
  const write = channel.events(batch, signal());
  reply(socket, { reason: "connection_lost" }, "error");
  await expect(write).rejects.toMatchObject({ code: "CONNECTION_LOST", retryable: true });
  await expect(write).rejects.toBeInstanceOf(GatewayRefusal);
  channel.close();
});
