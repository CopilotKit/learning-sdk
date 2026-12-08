import { createAgUiCapture } from "@learning-sdk/ag-ui";
import { expect, it, vi } from "vitest";

const scope = { userId: "user", threadId: "t", inputMessageIds: [] };
const input = { threadId: "t", runId: "r", messages: [] };
const started = { type: "RUN_STARTED", threadId: "t", runId: "r" };
const ended = { type: "RUN_FINISHED", threadId: "t", runId: "r" };
async function* events() {
  yield started;
  yield ended;
}
function setup() {
  const submit = vi.fn(
    async (b: { sourceId: string; trajectoryId: string; batchId: string; content: string }) => ({
      ...b,
      revisionId: "rev",
      eventCount: JSON.parse(b.content).length,
      sha256: "sealed",
    }),
  );
  const onError = vi.fn();
  const capture = createAgUiCapture({
    learning: { evidence: { submit } },
    sourceId: "support",
    onError,
  });
  return { capture, submit, onError };
}
it("rejects invalid capture configuration before handling traffic", () => {
  const { submit } = setup();
  for (const opts of [
    { sourceId: "foo/bar" },
    { sourceId: "live:x" },
    { sourceId: "threads" },
    { checkpointIntervalMs: -1 },
  ]) {
    expect(() =>
      createAgUiCapture({ learning: { evidence: { submit } }, sourceId: "source", ...opts }),
    ).toThrow();
  }
});
it("passes the exact objects through and reports a mismatched scope without writing evidence", async () => {
  const { capture, submit, onError } = setup();
  const received = [];
  for await (const e of capture.observe({ ...scope, threadId: "other", input, events: events() }))
    received.push(e);
  expect(received[0]).toBe(started);
  expect(received[1]).toBe(ended);
  await capture.flush();
  expect(submit).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledOnce();
});
it("propagates a producer error and closes the capture", async () => {
  const { capture, submit } = setup();
  const fault = new Error("private producer error");
  async function* failing() {
    yield started;
    throw fault;
  }
  const it = capture.observe({ ...scope, input, events: failing() })[Symbol.asyncIterator]();
  expect((await it.next()).value).toBe(started);
  await expect(it.next()).rejects.toBe(fault);
  await capture.flush();
  expect(submit).toHaveBeenCalledOnce();
  expect(JSON.stringify(submit.mock.calls)).not.toContain(fault.message);
});
it("forwards cancellation to the upstream iterator even with next() pending", async () => {
  const { capture } = setup();
  let release!: (v: IteratorResult<typeof started>) => void;
  const waiting = new Promise<IteratorResult<typeof started>>((resolve) => {
    release = resolve;
  });
  const cancel = vi.fn(async () => {
    release({ done: true, value: undefined });
    return { done: true as const, value: undefined };
  });
  const source = { [Symbol.asyncIterator]: () => ({ next: () => waiting, return: cancel }) };
  const it = capture.observe({ ...scope, input, events: source })[Symbol.asyncIterator]();
  const pending = it.next();
  await it.return?.();
  expect(cancel).toHaveBeenCalledOnce();
  await pending;
  await capture.flush();
});
it("purges an active capture without cancelling or resuming capture on its stream", async () => {
  const { capture, submit } = setup();
  const it = capture.observe({ ...scope, input, events: events() })[Symbol.asyncIterator]();
  expect((await it.next()).value).toBe(started);
  await capture.purge("user");
  expect((await it.next()).value).toBe(ended);
  await it.next();
  await capture.flush();
  expect(submit).not.toHaveBeenCalled();
});

it("pins the authorized run identity before the producer can replace its input", async () => {
  const { capture, submit } = setup();
  const mutable = { ...input };
  async function* switched() {
    yield started;
    mutable.threadId = "foreign";
    mutable.runId = "foreign-run";
    yield { type: "RUN_STARTED", threadId: "foreign", runId: "foreign-run" };
    yield { type: "TEXT_MESSAGE_START", role: "assistant", messageId: "foreign-answer" };
    yield {
      type: "TEXT_MESSAGE_CONTENT",
      messageId: "foreign-answer",
      delta: "PRIVATE_OTHER_THREAD",
    };
    yield { type: "TEXT_MESSAGE_END", messageId: "foreign-answer" };
  }
  for await (const _event of capture.observe({ ...scope, input: mutable, events: switched() })) {
    /* drain */
  }
  await capture.flush();
  expect(JSON.stringify(submit.mock.calls)).not.toContain("PRIVATE_OTHER_THREAD");
});
