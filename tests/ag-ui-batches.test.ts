import type { EvidenceBatch } from "@learning-sdk/server";
import { afterEach, expect, it, vi } from "vitest";
import { createBatchWriter, trajectoryIdFor } from "../packages/ag-ui/src/batches";
import { createProjection } from "../packages/ag-ui/src/projection.js";

const scope = { sourceId: "support", userId: "person", trajectoryId: "thread" };
const row = (id: number, text = "a") => ({
  id: String(id),
  event: { type: "CUSTOM", name: "label", value: text },
});
const setup = () => {
  const batches: EvidenceBatch[] = [];
  const writer = createBatchWriter(scope, (batch) => batches.push(batch), 100);
  return { writer, batches };
};
afterEach(() => vi.useRealTimers());

it("scopes the stable trajectory to the source, tenant, subject and thread without leaking identifiers", () => {
  const id = trajectoryIdFor("source", "tenant", "private user", "external thread");
  expect(id).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/);
  expect(id).not.toContain("private");
  expect(id).toBe(trajectoryIdFor("source", "tenant", "private user", "external thread"));
  for (const args of [
    ["source", "b", "private user", "external thread"],
    ["source", "tenant", "private", "userexternal thread"],
    ["another", "tenant", "private user", "external thread"],
  ] as const)
    expect(trajectoryIdFor(args[0], args[1], args[2], args[3])).not.toBe(id);
});
it("keeps UTF-8 files, including punctuation, and per-file record count under the API limits", () => {
  const { writer, batches } = setup();
  for (let i = 0; i < 4097; i++) writer.emit(row(i));
  for (let i = 4097; i < 4130; i++) writer.emit(row(i, "猫".repeat(20000)));
  writer.finish();
  const rows = batches.flatMap((batch) => {
    expect(Buffer.byteLength(batch.content)).toBeLessThanOrEqual(1024 * 1024);
    const rows: { id: string }[] = JSON.parse(batch.content);
    expect(rows.length).toBeLessThanOrEqual(4096);
    expect(batch).toMatchObject({ ...scope, format: "ag-ui" });
    return rows;
  });
  expect(rows.map((r) => r.id)).toEqual(Array.from({ length: 4130 }, (_, i) => String(i)));
  expect(new Set(batches.map((b) => b.batchId)).size).toBe(batches.length);
});
it("records oversized or conflicting rows as gaps and deduplicates equal rows within a file", () => {
  const { writer, batches } = setup();
  writer.emit(row(1));
  writer.emit(row(1));
  writer.emit(row(1, "changed"));
  writer.emit(row(2, "猫".repeat(24000)));
  writer.finish();
  expect(JSON.parse(batches[0]?.content ?? "null")).toEqual([row(1)]);
  expect(batches[0]?.gaps).toHaveLength(2);
});
it("checkpoints only pending events, cancels timers, and forgets a purged run", () => {
  vi.useFakeTimers();
  const { writer, batches } = setup();
  writer.emit(row(1));
  vi.advanceTimersByTime(100);
  expect(batches).toHaveLength(1);
  writer.emit(row(2));
  writer.discard();
  vi.runAllTimers();
  writer.finish();
  expect(batches).toHaveLength(1);
});

it("repeats only the role or call reference needed to read a later checkpoint on its own", () => {
  vi.useFakeTimers();
  const { writer, batches } = setup();
  writer.emit({
    id: "open",
    event: { type: "TOOL_CALL_START", runId: "r", toolCallId: "c", toolCallName: "save" },
  });
  writer.emit({
    id: "msg",
    event: { type: "TEXT_MESSAGE_START", runId: "r", messageId: "m", role: "assistant" },
  });
  vi.advanceTimersByTime(100);
  writer.emit({
    id: "response",
    event: {
      type: "TOOL_CALL_RESULT",
      runId: "r",
      toolCallId: "c",
      toolName: "save",
      content: "ok",
    },
  });
  writer.emit({
    id: "reply",
    event: {
      type: "TEXT_MESSAGE_CONTENT",
      runId: "r",
      messageId: "m",
      role: "assistant",
      delta: "done",
    },
  });
  writer.finish();
  const second = JSON.parse(batches[1]?.content ?? "null");
  expect(second.map((r: { event: { type: string } }) => r.event.type)).toEqual([
    "TOOL_CALL_START",
    "TOOL_CALL_RESULT",
    "TEXT_MESSAGE_START",
    "TEXT_MESSAGE_CONTENT",
  ]);
  expect(second[0]).toMatchObject({
    event: {
      name: "ag-ui.tool-reference",
      contextOnly: true,
      toolCallId: "c",
      toolCallName: "save",
    },
  });
  expect(second[2]).toMatchObject({
    event: { contextOnly: true, messageId: "m", role: "assistant" },
  });
  expect(second[0].event).not.toHaveProperty("content");
});

it.each(["live", "historical"] as const)(
  "keeps exactly one context opener owned by the caller for a %s result from another executor",
  (mode) => {
    vi.useFakeTimers();
    const { writer, batches } = setup();
    const history = {
      id: "previous",
      role: "assistant",
      subagentRunId: "caller",
      toolCalls: [{ type: "function", id: "c", function: { name: "save" } }],
    };
    const p = createProjection({
      scope: { userId: "person", threadId: "thread", inputMessageIds: [] },
      input: { threadId: "thread", runId: "run", messages: mode === "historical" ? [history] : [] },
      policy: { tools: { save: { result: ["status"] } } },
      emit: writer.emit,
      gap: writer.gap,
    });
    p.event({ type: "RUN_STARTED", threadId: "thread", runId: "run" });
    if (mode === "live") {
      p.event({
        type: "TOOL_CALL_START",
        toolCallId: "c",
        toolCallName: "save",
        subagentRunId: "caller",
      });
      p.event({ type: "TOOL_CALL_END", toolCallId: "c", subagentRunId: "caller" });
      vi.advanceTimersByTime(100);
    }
    p.event({
      type: "TOOL_CALL_RESULT",
      toolCallId: "c",
      messageId: "m",
      subagentRunId: "executor",
      content: '{"status":"saved"}',
    });
    p.event({ type: "RUN_FINISHED", threadId: "thread", runId: "run" });
    p.finish("complete");
    writer.finish();
    const rows: { event: Record<string, unknown> }[] = JSON.parse(batches.at(-1)?.content ?? "[]");
    expect(rows.filter((row) => row.event.type === "TOOL_CALL_START")).toMatchObject([
      { event: { contextOnly: true, subagentRunId: "caller", toolCallName: "save" } },
    ]);
    expect(rows.filter((row) => row.event.type === "TOOL_CALL_RESULT")).toMatchObject([
      { event: { subagentRunId: "executor", toolCallSubagentRunId: "caller" } },
    ]);
  },
);
