import { createHash } from "node:crypto";
import { EventType, HttpAgent } from "@ag-ui/client";
import { createAgUiCapture } from "@learning-sdk/ag-ui";
import { createLearningSdk } from "@learning-sdk/server";
import { chat, toolDefinition } from "@tanstack/ai";
import { fakeText } from "@tanstack/ai/testing";
import { expect, it } from "vitest";
import { fakeIntelligence, ROOT } from "./support/fake-intelligence";

const threadId = "booking";
const scope = { userId: "traveler", threadId, inputMessageIds: ["accepted"] };
const accepted = { id: "accepted", role: "user" as const, content: "Move me to seat 12C." };
const history = { id: "old", role: "user" as const, content: "PRIVATE_HISTORY" };
const input = {
  threadId,
  runId: "run-one",
  messages: [history, accepted],
  state: { token: "PRIVATE_STATE" },
  context: [],
  tools: [],
  forwardedProps: { session: "PRIVATE_METADATA" },
};

function server() {
  const batches: Array<{
    content: string;
    endUserId: string;
    trajectoryId: string;
    gaps?: string[];
  }> = [];
  const { fetch } = fakeIntelligence({
    [`POST ${ROOT}/learning/evidence/sources/booking-agent/batches`]: ({ headers, body }) => {
      const batch = body as (typeof batches)[number];
      batches.push(batch);
      return Response.json({
        sourceId: "booking-agent",
        batchId: headers.get("idempotency-key"),
        trajectoryId: batch.trajectoryId,
        revisionId: `seal-${batches.length}`,
        sha256: createHash("sha256").update(batch.content).digest("hex"),
        eventCount: JSON.parse(batch.content).length,
      });
    },
  });
  const learning = createLearningSdk({ apiKey: "synthetic-key", fetch });
  const capture = createAgUiCapture({
    learning,
    sourceId: "booking-agent",
  });
  return { batches, capture };
}

function bookingAgent(authorizedThread: string) {
  return new HttpAgent({
    url: "http://agent.test",
    threadId: authorizedThread,
    initialMessages: [history, accepted],
    fetch: async (_url, init) => {
      const { threadId, runId } = JSON.parse(String(init.body));
      const messageId = `reply-${runId}`;
      const frames = [
        { type: EventType.RUN_STARTED, threadId, runId },
        { type: EventType.TEXT_MESSAGE_START, role: "assistant", messageId },
        { type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta: "Checking your seat." },
        { type: EventType.TEXT_MESSAGE_END, messageId },
        { type: EventType.RUN_FINISHED, threadId, runId },
      ];
      return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
}

it("captures accepted input on cloned AG-UI agents and keeps concurrent runs distinct", async () => {
  const { capture, batches } = server();
  const template = bookingAgent(threadId);
  template.use(capture.middleware(scope));
  const agents: HttpAgent[] = [template.clone(), template.clone()];
  const runs = await Promise.all(
    agents.map((agent, index) => agent.runAgent({ runId: `booking-${index}` })),
  );
  for (const result of runs) {
    expect(result.newMessages).toHaveLength(1);
    expect(result.newMessages[0]?.content).toBe("Checking your seat.");
  }
  await capture.flush();
  expect(batches).toHaveLength(2);
  expect(new Set(batches.map((batch) => batch.trajectoryId)).size).toBe(1);
  for (const batch of batches) {
    expect(batch.endUserId).toBe("traveler");
    expect(batch.content).toContain(accepted.content);
    expect(batch.content).toContain("Checking your seat.");
    expect(batch.content).not.toContain(history.content);
    expect(batch.content.includes("booking-0")).not.toBe(batch.content.includes("booking-1"));
  }
});

it("revokes middleware installed before consent withdrawal even when the agent runs later", async () => {
  const { capture, batches } = server();
  const agent = bookingAgent(threadId);
  agent.use(capture.middleware(scope));
  await capture.purge(scope.userId);
  const result = await agent.runAgent({ runId: "delayed" });
  expect(result.newMessages[0]?.content).toBe("Checking your seat.");
  await capture.flush();
  expect(batches).toHaveLength(0);
});

it("forwards each TanStack AI chunk and captures a tool result after its model-call finish", async () => {
  const { capture, batches } = server();
  const model = fakeText();
  model.setResponses([
    { toolCalls: [{ name: "setSeat", id: "seat-call", input: { seat: "12C" } }] },
    { text: "Your seat is 12C." },
  ]);
  let executions = 0;
  const tool = toolDefinition({ name: "setSeat", description: "Request a seat" }).server(() => {
    executions++;
    return {
      status: "confirmed",
      booking: { seat: "12C", notes: ["window"], apiKey: "PRIVATE_KEY" },
    };
  });
  const chunks = chat({
    adapter: model,
    threadId,
    runId: input.runId,
    messages: [accepted],
    tools: [tool],
  });
  const source: unknown[] = [];
  async function* tap() {
    for await (const chunk of chunks) {
      source.push(chunk);
      yield chunk;
    }
  }
  const output: unknown[] = [];
  for await (const chunk of capture.observe({ input, events: tap(), ...scope })) output.push(chunk);
  expect(model.state.callCount).toBe(2);
  expect(executions).toBe(1);
  expect(source.length).toBeGreaterThan(2);
  expect(output.length).toBe(source.length);
  for (const [index, chunk] of output.entries()) expect(chunk).toBe(source[index]);
  await capture.flush();
  expect(batches).toHaveLength(1);
  const events = JSON.parse(batches[0]?.content ?? "[]").map((r: { event: unknown }) => r.event);
  expect(events).toContainEqual(
    expect.objectContaining({
      type: "TOOL_CALL_RESULT",
      toolCallId: "seat-call",
      content: JSON.stringify({ status: "confirmed", booking: { seat: "12C", notes: ["window"] } }),
    }),
  );
  expect(events).toContainEqual(
    expect.objectContaining({ type: "TOOL_CALL_ARGS", delta: '{"seat":"12C"}' }),
  );
  expect(batches[0]?.content).toContain("Your seat is 12C.");
  expect(batches[0]?.content).toContain(accepted.content);
  expect(batches[0]?.content).not.toMatch(/PRIVATE_/u);
});

it("forwards an upstream failure and closes an early-returned iterator", async () => {
  const { capture, batches } = server();
  const failure = new Error("PRIVATE_ERROR");
  let closed = 0;
  async function* generate(runId: string) {
    try {
      yield { type: EventType.RUN_STARTED, threadId, runId };
      throw failure;
    } finally {
      closed++;
    }
  }
  for (const stop of ["return", "error"]) {
    const iterable = capture.observe({
      ...scope,
      input: { ...input, runId: stop },
      events: generate(stop),
    });
    const iterator = iterable[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toEqual({
      type: EventType.RUN_STARTED,
      threadId,
      runId: stop,
    });
    if (stop === "return") await iterator.return?.();
    else await expect(iterator.next()).rejects.toBe(failure);
  }
  await capture.flush();
  expect(closed).toBe(2);
  expect(batches).toHaveLength(2);
  expect(JSON.stringify(batches)).not.toContain("PRIVATE_ERROR");
});

it("streams a run for another thread without attributing it to the authorized user", async () => {
  const { capture, batches } = server();
  const agent = bookingAgent("another-thread");
  agent.use(capture.middleware(scope));
  expect((await agent.runAgent({ runId: "unrelated" })).newMessages).toHaveLength(1);
  await capture.flush();
  expect(batches).toHaveLength(0);
});
