// @vitest-environment jsdom

import { createCaptureTokenSigner } from "@learning-sdk/core/internal";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createLearningController } from "../packages/browser/src/auto";
import { FakeSocket } from "./support/fake-socket";

const signer = createCaptureTokenSigner("test-project");
async function token(user = "alice", trajectoryId = "t1") {
  return signer.sign({
    user: await signer.userDigest(user),
    trajectoryId,
    joinToken: "join",
    socketUrl: "wss://gateway.example/client",
    issuedAt: Date.now(),
    expiresAt: Date.now() + 30_000,
  });
}

let capture: ReturnType<typeof createLearningController>;
const fetchToken = vi.fn<typeof fetch>();
const errors = vi.fn();
const reply = async () => new Response(await token());
const events = (socket: FakeSocket) => socket.sent.filter((frame) => frame[3] === "events");

async function openSocket(index = 0) {
  const socket = await vi.waitFor(() => {
    const found = FakeSocket.all[index];
    if (!found) throw new Error("Waiting for capture socket");
    return found;
  });
  socket.open();
  socket.join();
  return socket;
}

async function ack(socket: FakeSocket, index: number) {
  const frame = await vi.waitFor(() => {
    const found = events(socket)[index];
    if (!found) throw new Error("Waiting for capture events");
    return found;
  });
  const batch = frame[4].events as { name: string; value: { seq: number } }[];
  socket.receive([
    frame[0],
    frame[1],
    frame[2],
    "phx_reply",
    {
      status: "ok",
      response: { accepted: batch.length, rejected: 0, highestSeq: batch.at(-1)?.value.seq },
    },
  ]);
  return batch;
}

beforeEach(() => {
  window.history.replaceState(null, "", "/contacts?secret=hidden#fragment");
  FakeSocket.all.length = 0;
  fetchToken.mockReset().mockImplementation(reply);
  errors.mockReset();
  vi.stubGlobal("fetch", fetchToken);
  vi.stubGlobal("WebSocket", FakeSocket);
  capture = createLearningController(() => ({ onError: errors }));
});

afterEach(() => {
  capture.dispose();
  window.dispatchEvent(new Event("pagehide"));
  vi.useRealTimers();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

it("stays idle until enabled and emits one projected page after the join", async () => {
  expect(capture.log("anonymous")).toBe(false);
  await Promise.resolve();
  expect(fetchToken).not.toHaveBeenCalled();
  capture.setEnabled(true);
  capture.setEnabled(true);
  const socket = await openSocket();
  expect(await ack(socket, 0)).toEqual([
    {
      name: "page",
      type: "CUSTOM",
      timestamp: expect.any(Number),
      value: { pathname: "/contacts", seq: expect.any(Number) },
    },
  ]);
  expect(fetchToken).toHaveBeenCalledTimes(1);
});

it("orders a custom event with automatic navigation in the same trajectory", async () => {
  capture.setEnabled(true);
  const socket = await openSocket();
  await ack(socket, 0);
  window.history.pushState(null, "", "/contacts/new?secret=x");
  expect(capture.log("contact.created", { source: "editor" })).toBe(true);
  expect((await ack(socket, 1)).map(({ name, value }) => [name, { ...value, seq: 0 }])).toEqual([
    ["navigation", { from: "/contacts", to: "/contacts/new", seq: 0 }],
    ["contact.created", { source: "editor", seq: 0 }],
  ]);
});

it("invalidates a pending token request and any bound logger when disabled", async () => {
  let resolve!: (response: Response) => void;
  fetchToken.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  capture.setEnabled(true);
  await vi.waitFor(() => expect(fetchToken).toHaveBeenCalledTimes(1));
  capture.setEnabled(false);
  expect(fetchToken.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  resolve(await reply());
  capture.setEnabled(true);
  const socket = await openSocket();
  await ack(socket, 0);
  const oldLog = capture.log.forSession();
  capture.setEnabled(false);
  capture.setEnabled(true);
  await ack(await openSocket(1), 0);
  expect(oldLog("contact.created")).toBe(false);
  expect(capture.log("contact.created")).toBe(true);
  expect(fetchToken.mock.calls[2]?.[1]?.body).toBe("");
  expect(FakeSocket.all).toHaveLength(2);
});

it("stops a terminal authorization failure until capture is reenabled", async () => {
  fetchToken.mockResolvedValueOnce(new Response(null, { status: 401 }));
  capture.setEnabled(true);
  await vi.waitFor(() =>
    expect(errors).toHaveBeenCalledWith(
      expect.objectContaining({ code: "UNAUTHORIZED", retryable: false }),
    ),
  );
  expect(FakeSocket.all).toHaveLength(0);
  expect(capture.log("contact.created")).toBe(false);
});

it("drops the old outbox if a reconnect returns a different verified user", async () => {
  fetchToken
    .mockImplementationOnce(reply)
    .mockImplementation(async () => new Response(await token("bob", "t2")));
  capture.setEnabled(true);
  const alice = await openSocket();
  await ack(alice, 0);
  const oldLog = capture.log.forSession();
  vi.useFakeTimers();
  alice.drop();
  expect(capture.log("alice.saved")).toBe(true);
  // Advance through the first reconnect's jittered backoff before waiting for the socket.
  await vi.advanceTimersByTimeAsync(1_000);
  const bob = await openSocket(1);
  expect(bob.sent[0]?.[2]).toBe("trajectory:t2");
  expect((await ack(bob, 0)).map(({ name }) => name)).toEqual(["page"]);
  expect(oldLog("alice.saved")).toBe(false);
  expect(capture.log("bob.saved")).toBe(true);
  expect((await ack(bob, 1)).map(({ name }) => name)).toEqual(["bob.saved"]);
}, 3000);

it("leaves capture stopped if beforeSend signs out during the initial page", async () => {
  const filter = vi.fn(({ name }: { name: string }) => {
    if (filter.mock.calls.length === 1) capture.setEnabled(false);
    return { name };
  });
  capture = createLearningController(() => ({ beforeSend: filter }));
  const socket = await openSocketAfterEnabling();
  await vi.waitFor(() => expect(socket.sent.some((frame) => frame[3] === "finish")).toBe(true));
  window.history.pushState(null, "", "/another-page");
  capture.setEnabled(true);
  const next = await openSocket(1);
  await ack(next, 0);
  window.history.pushState(null, "", "/third-page");
  await ack(next, 1);
  expect(filter.mock.calls.map(([event]) => event.name)).toEqual(["page", "page", "navigation"]);
});

async function openSocketAfterEnabling() {
  capture.setEnabled(true);
  return openSocket();
}

it("sends only the filtered events and fails closed on a bad callback", async () => {
  capture = createLearningController(() => ({
    onError: errors,
    beforeSend(event) {
      if (event.name === "drop") return null;
      if (event.name === "bad") throw Error("bad filter");
      if (event.name === "contact.created") return { ...event, value: { source: "editor" } };
      return event;
    },
  }));
  const socket = await openSocketAfterEnabling();
  await ack(socket, 0);
  expect(capture.log("drop")).toBe(false);
  expect(capture.log("bad")).toBe(false);
  expect(capture.log("contact.created", { private: "remove" })).toBe(true);
  expect(await ack(socket, 1)).toEqual([
    expect.objectContaining({
      name: "contact.created",
      value: { source: "editor", seq: expect.any(Number) },
    }),
  ]);
  expect(errors).toHaveBeenCalledWith(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
});

it("fetches a double-slash pathname from the verified origin", async () => {
  const local = new URL("/capture", window.location.href);
  local.pathname = "//other.example/capture";
  capture = createLearningController(() => ({ tokenEndpoint: local.href }));
  const socket = await openSocketAfterEnabling();
  await ack(socket, 0);
  expect(fetchToken.mock.calls[0]?.[0]).toBe(local.href);
});

it("does not request another token when an error callback disables recording", async () => {
  capture = createLearningController(() => ({
    onError(error) {
      errors(error);
      capture.setEnabled(false);
    },
  }));
  const socket = await openSocketAfterEnabling();
  await ack(socket, 0);
  vi.useFakeTimers();
  try {
    socket.drop();
    await vi.advanceTimersByTimeAsync(1050);
    expect(errors).toHaveBeenCalledWith(expect.objectContaining({ code: "NETWORK_ERROR" }));
    expect(fetchToken).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
