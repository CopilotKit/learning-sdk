import { describe, expect, it } from "vitest";
import { createProjection } from "../packages/ag-ui/src/projection.js";

type Event = Record<string, unknown>;
const threadId = "app-thread";

function capture(messages: unknown[] = [], inputMessageIds: string[] = [], runId = "run") {
  const rows: { id: string; event: Event }[] = [];
  const gaps: string[] = [];
  const observer = createProjection({
    input: { threadId, runId, messages },
    scope: { threadId, userId: "user", inputMessageIds },
    emit: (row) => rows.push(row),
    gap: (reason) => gaps.push(reason),
  });
  const send = (type: string, data: Event = {}) => observer.event({ type, ...data });
  const start = (id = runId, extra: Event = {}) =>
    send("RUN_STARTED", { threadId, runId: id, ...extra });
  const end = (id = runId, extra: Event = {}) =>
    send("RUN_FINISHED", { threadId, runId: id, ...extra });
  const of = (type: string) =>
    rows.filter((row) => row.event.type === type).map((row) => row.event);
  return { rows, gaps, send, start, end, of, finish: observer.finish };
}

describe("external run projection", () => {
  it("projects exactly the accepted user text parts, using identical evidence across requests", () => {
    const newest = {
      id: "new",
      role: "user",
      content: [
        { type: "text", text: "Change " },
        { type: "image", source: "PRIVATE" },
        { type: "text", text: "seat." },
      ],
      metadata: "PRIVATE",
    };
    const messages = [
      { id: "old", role: "user", content: "unsent" },
      { id: "sys", role: "system", content: "PRIVATE" },
      newest,
    ];
    const first = capture(messages, ["new", "new", "sys"]);
    const repeated = capture([...messages, newest], ["new"], "another-run");
    expect(first.of("TEXT_MESSAGE_CONTENT").map((e) => e.delta)).toEqual(["Change seat."]);
    expect(first.rows).toEqual(repeated.rows);
    expect(first.of("TEXT_MESSAGE_START")[0]).toMatchObject({
      messageId: "new",
      role: "user",
      origin: "accepted-input",
    });
    expect(JSON.stringify(first.rows)).not.toMatch(/PRIVATE|unsent/);
    first.start();
    first.send("TEXT_MESSAGE_CHUNK", { messageId: "new", role: "user", delta: "echo" });
    first.send("TEXT_MESSAGE_CHUNK", { messageId: "history-echo", role: "user", delta: "PRIVATE" });
    first.end();
    expect(first.of("TEXT_MESSAGE_CONTENT")).toHaveLength(1);
  });

  it("starts at the requested run and captures attributed children without admitting replay", () => {
    const c = capture();
    c.start("replayed");
    c.send("TEXT_MESSAGE_CHUNK", { messageId: "old", delta: "PRIVATE" });
    c.end("replayed");
    c.start("foreign", { threadId: "another", parentRunId: "run" });
    c.end("foreign", { threadId: "another" });
    c.start();
    c.start("child", { parentRunId: "run" });
    c.send("TEXT_MESSAGE_CHUNK", { messageId: "a", delta: "child text" });
    c.end("child");
    c.end();
    expect(c.of("RUN_STARTED").map((e) => e.runId)).toEqual(["run", "child"]);
    expect(c.of("TEXT_MESSAGE_CONTENT")).toMatchObject([{ delta: "child text", runId: "child" }]);
    expect(JSON.stringify(c.rows)).not.toMatch(/PRIVATE|replayed|foreign/);
  });

  it("normalizes shorthand, keeps tool/text ordering and redacts assembled text", () => {
    const c = capture();
    c.start();
    c.send("TEXT_MESSAGE_CHUNK", { messageId: "a", delta: "Move " });
    c.send("TEXT_MESSAGE_CHUNK", { delta: "now" });
    c.send("TOOL_CALL_CHUNK", {
      toolCallId: "c",
      toolCallName: "seat",
      parentMessageId: "a",
      delta: '{"seat":"12',
    });
    c.send("TOOL_CALL_CHUNK", { delta: 'A","headers":"PRIVATE"}' });
    c.send("TOOL_CALL_RESULT", {
      toolCallId: "c",
      messageId: "t",
      content: '{"seat":"12A","authorization":"PRIVATE"}',
    });
    c.end();
    expect(c.rows.map((r) => r.event.type)).toEqual([
      "RUN_STARTED",
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_END",
      "TOOL_CALL_START",
      "TOOL_CALL_ARGS",
      "TOOL_CALL_END",
      "TOOL_CALL_RESULT",
      "RUN_FINISHED",
    ]);
    expect(c.of("TEXT_MESSAGE_CONTENT")[0]?.delta).toBe("Move now");
    expect(c.of("TOOL_CALL_ARGS")[0]?.delta).toBe('{"seat":"12A"}');
    expect(c.of("TOOL_CALL_RESULT")[0]).toMatchObject({
      content: '{"seat":"12A"}',
      toolName: "seat",
      toolCallId: "c",
    });
    expect(JSON.stringify(c.rows)).not.toContain("PRIVATE");
  });

  it("keeps parallel argument buffers separate and resolves a selected frontend result from history", () => {
    const c = capture();
    c.start();
    for (const id of ["a", "b"])
      c.send("TOOL_CALL_START", { toolCallId: id, toolCallName: "seat" });
    for (const id of ["b", "a"]) c.send("TOOL_CALL_ARGS", { toolCallId: id, delta: '{"seat":"' });
    for (const id of ["a", "b"]) {
      c.send("TOOL_CALL_ARGS", { toolCallId: id, delta: `${id}"}` });
      c.send("TOOL_CALL_END", { toolCallId: id });
    }
    c.end("run", { outcome: { type: "success", pendingToolCallIds: ["b"] } });
    expect(c.of("TOOL_CALL_ARGS").map((e) => [e.toolCallId, e.delta])).toEqual([
      ["a", '{"seat":"a"}'],
      ["b", '{"seat":"b"}'],
    ]);
    expect(c.of("RUN_FINISHED")[0]?.outcome).toEqual({
      type: "success",
      pendingToolCallIds: ["b"],
    });
    const d = capture(
      [
        {
          id: "previous",
          role: "assistant",
          content: "PRIVATE",
          toolCalls: [
            { type: "function", id: "b", function: { name: "seat", arguments: "PRIVATE" } },
          ],
        },
        { id: "late", role: "tool", toolCallId: "b", content: '{"seat":"12B"}' },
      ],
      ["late"],
      "next",
    );
    expect(d.of("TOOL_CALL_RESULT")).toMatchObject([
      { toolName: "seat", toolCallId: "b", messageId: "late", content: '{"seat":"12B"}' },
    ]);
    d.start();
    d.send("TOOL_CALL_RESULT", { messageId: "late", toolCallId: "b", content: '{"seat":"12B"}' });
    expect(d.of("TOOL_CALL_RESULT")).toHaveLength(1);
    expect(JSON.stringify(d.rows)).not.toContain("PRIVATE");
  });

  it("marks an unavailable result as omitted without suggesting that the tool succeeded", () => {
    const c = capture();
    c.start();
    c.send("TOOL_CALL_START", { toolCallId: "call", toolCallName: "seat" });
    c.send("TOOL_CALL_END", { toolCallId: "call" });
    c.send("TOOL_CALL_RESULT", { messageId: "res", toolCallId: "call", content: "x".repeat(8193) });
    c.end();
    expect(c.of("CUSTOM")).toMatchObject([
      { name: "ag-ui.tool-result-omitted", toolCallId: "call", messageId: "res" },
    ]);
    expect(c.of("TOOL_CALL_RESULT")).toHaveLength(0);
  });

  it("protects private roles and removes nested private fields before evidence is queued", () => {
    const fields = [
      "count",
      "headers",
      "rawEvent",
      "forwarded_props",
      "encryptedValue",
      "apiKey",
      "authorization",
      "constructor",
    ];
    const c = capture();
    c.start("run", { input: { state: "PRIVATE" }, metadata: "PRIVATE" });
    c.send("TEXT_MESSAGE_START", { messageId: "system", role: "system" });
    c.send("TEXT_MESSAGE_CONTENT", { messageId: "system", delta: "PRIVATE" });
    c.send("TEXT_MESSAGE_END", { messageId: "system" });
    c.send("REASONING_MESSAGE_CHUNK", { messageId: "reason", delta: "PRIVATE" });
    c.send("STATE_SNAPSHOT", { snapshot: "PRIVATE" });
    c.send("CUSTOM", {
      name: "chosen",
      value: Object.fromEntries(fields.map((f) => [f, f === "count" ? 3 : "PRIVATE"])),
    });
    c.send("CUSTOM", {
      name: "product.payload",
      value: { label: "saved", details: [{ password: "PRIVATE", status: "ok" }] },
    });
    c.end("run", {
      result: "PRIVATE",
      outcome: {
        type: "interrupt",
        interrupts: [
          { id: "pause", reason: "PRIVATE", responseSchema: "PRIVATE", toolCallId: "call" },
        ],
      },
    });
    expect(c.of("CUSTOM")).toMatchObject([
      { name: "chosen", value: { count: 3 } },
      { name: "product.payload", value: { label: "saved", details: [{ status: "ok" }] } },
    ]);
    expect(c.of("RUN_FINISHED")[0]?.outcome).toEqual({
      type: "interrupt",
      interrupts: [{ id: "pause", toolCallId: "call" }],
    });
    expect(JSON.stringify([c.rows, c.gaps])).not.toContain("PRIVATE");
  });

  it("distinguishes early and late run errors, transport failure, EOF and consumer cancellation", () => {
    const early = capture();
    early.send("RUN_ERROR", { message: "PRIVATE" });
    early.finish("complete");
    expect(early.of("RUN_ERROR")).toMatchObject([{ phase: "before-start" }]);
    expect(JSON.stringify(early.rows)).not.toContain("PRIVATE");
    const late = capture();
    late.start();
    late.end();
    late.send("RUN_ERROR", { message: "PRIVATE" });
    late.finish("complete");
    expect(late.of("RUN_ERROR")).toMatchObject([{ phase: "after-finish" }]);
    for (const reason of ["complete", "error", "cancel"] as const) {
      const c = capture();
      c.start();
      c.send("TEXT_MESSAGE_START", { messageId: "a" });
      c.send("TEXT_MESSAGE_CONTENT", { messageId: "a", delta: "partial" });
      c.finish(reason);
      c.finish(reason);
      expect(c.of("TEXT_MESSAGE_END")).toMatchObject([{ incomplete: true }]);
      expect(c.of("CUSTOM")).toMatchObject([
        { name: "ag-ui.observation-ended", value: { reason } },
      ]);
    }
  });

  it("bounds envelopes and omits oversized text and arguments", () => {
    const c = capture();
    c.start();
    c.send("TEXT_MESSAGE_CHUNK", { messageId: "a", delta: "PRIVATE".repeat(2000) });
    c.send("TOOL_CALL_CHUNK", {
      toolCallId: "huge",
      toolCallName: "seat",
      delta: `{"seat":"PRIVATE${"🐙".repeat(50000)}`,
    });
    c.send("TOOL_CALL_CHUNK", { delta: '"}' });
    c.end();
    expect(c.of("TEXT_MESSAGE_CONTENT")).toHaveLength(0);
    expect(c.of("TOOL_CALL_ARGS")).toHaveLength(0);
    expect(c.gaps.length).toBeGreaterThan(0);
    expect(JSON.stringify([c.rows, c.gaps])).not.toContain("PRIVATE");
    expect(c.rows.every((row) => Buffer.byteLength(JSON.stringify(row)) <= 65536)).toBe(true);
  });
});

it("removes recognized credentials and media before buffering output", () => {
  const c = capture(
    [
      { id: "secret", role: "user", content: "password=PRIVATE_A" },
      { id: "plain", role: "user", content: "Move to seat 12C." },
    ],
    ["secret", "plain"],
  );
  c.start();
  c.send("TEXT_MESSAGE_CHUNK", { messageId: "m", delta: "Bea" });
  c.send("TEXT_MESSAGE_CHUNK", { delta: "rer PRIVATE_B" });
  c.send("TOOL_CALL_CHUNK", {
    toolCallId: "c",
    toolCallName: "seat",
    delta: '{"seat":"-----BEGIN PRIVATE KEY----- PRIVATE_KEY"}',
  });
  c.send("TOOL_CALL_RESULT", {
    messageId: "t",
    toolCallId: "c",
    content: '{"seat":"picture: data:image/png;base64,PRIVATE_MEDIA"}',
  });
  c.send("CUSTOM", { name: "measure", value: { label: "api_key=PRIVATE_C" } });
  c.end();
  expect(JSON.stringify([c.rows, c.gaps])).not.toContain("PRIVATE");
  expect(c.of("TEXT_MESSAGE_CONTENT").some((e) => e.delta === "Move to seat 12C.")).toBe(true);
});

it("keeps credential tails out when a text span crosses the accumulation limit", () => {
  const c = capture();
  c.start();
  c.send("TEXT_MESSAGE_CHUNK", { messageId: "long", delta: `${" ".repeat(8190)}Be` });
  c.send("TEXT_MESSAGE_CHUNK", { delta: "arer PRIVATE_SUFFIX" });
  c.end();
  expect(JSON.stringify(c.rows)).not.toContain("PRIVATE_SUFFIX");
});

it("keeps TanStack's next tool result and assistant reply in the same run across a model-call finish", () => {
  const c = capture();
  c.start();
  c.send("TOOL_CALL_CHUNK", { toolCallId: "call", toolCallName: "seat", delta: '{"seat":"2B"}' });
  c.end("run", { metadata: { tanstack: { finishReason: "tool_calls", extra: "PRIVATE" } } });
  c.send("TOOL_CALL_RESULT", { messageId: "r", toolCallId: "call", content: '{"seat":"2B"}' });
  c.send("TEXT_MESSAGE_CHUNK", { messageId: "answer", delta: "Now in 2B." });
  c.end("run", { metadata: { tanstack: { finishReason: "stop" } } });
  expect(c.of("TOOL_CALL_RESULT")).toMatchObject([{ toolName: "seat", content: '{"seat":"2B"}' }]);
  expect(c.of("TEXT_MESSAGE_CONTENT")).toMatchObject([{ delta: "Now in 2B." }]);
  expect(new Set(c.rows.map((row) => row.id)).size).toBe(c.rows.length);
  expect(JSON.stringify(c.rows)).not.toContain("PRIVATE");
});

it("keeps concurrent subagent chunk attribution, including a uniquely identifiable continuation", () => {
  const c = capture();
  c.start();
  c.send("SUBAGENT_STARTED", { subagentRunId: "child", name: "helper" });
  c.send("TEXT_MESSAGE_CHUNK", { subagentRunId: "child", messageId: "answer", delta: "child " });
  c.send("TEXT_MESSAGE_CHUNK", { delta: "only" });
  c.send("TEXT_MESSAGE_CHUNK", { messageId: "parent", delta: "parent" });
  c.send("SUBAGENT_FINISHED", { subagentRunId: "child", outcome: { type: "success" } });
  c.end();
  expect(c.of("TEXT_MESSAGE_CONTENT")).toMatchObject([
    { messageId: "answer", delta: "child only", subagentRunId: "child" },
    { messageId: "parent", delta: "parent" },
  ]);
});

it("treats unrelated explicit run attribution and conflicting accepted message IDs as gaps", () => {
  const c = capture(
    [
      { id: "clash", role: "user", content: "PRIVATE_a" },
      { id: "clash", role: "user", content: "PRIVATE_b" },
    ],
    ["clash"],
  );
  c.start();
  c.send("TEXT_MESSAGE_CHUNK", {
    messageId: "wrong-thread",
    threadId: "elsewhere",
    delta: "PRIVATE_c",
  });
  c.send("TEXT_MESSAGE_CHUNK", { messageId: "wrong-run", runId: "another", delta: "PRIVATE_d" });
  c.end();
  expect(JSON.stringify(c.rows)).not.toContain("PRIVATE");
  expect(c.gaps.length).toBeGreaterThan(0);
});

it("excludes internal Learning event names even if explicitly requested", () => {
  const names = [
    "thread.message",
    "learning.evidence_gap",
    "ag-ui.observation-ended",
    "ag-ui.tool-result-omitted",
  ];
  const c = capture();
  c.start();
  for (const name of names) c.send("CUSTOM", { name, value: { message: "PRIVATE" } });
  c.end();
  expect(c.of("CUSTOM")).toHaveLength(0);
  expect(c.gaps.length).toBeGreaterThan(0);
});

it("drops a stale output echo of protected input even when the output omits its role", () => {
  const c = capture([{ role: "developer", id: "internal", content: "PRIVATE" }]);
  c.start();
  c.send("TEXT_MESSAGE_CHUNK", { messageId: "internal", delta: "PRIVATE" });
  c.end();
  expect(JSON.stringify(c.rows)).not.toContain("PRIVATE");
});

it("refuses ambiguous message and tool IDs instead of attributing content to the wrong role or tool", () => {
  const c = capture();
  c.start();
  c.send("TEXT_MESSAGE_START", { messageId: "m", role: "assistant" });
  c.send("TEXT_MESSAGE_START", { messageId: "m", role: "developer" });
  c.send("TEXT_MESSAGE_CONTENT", { messageId: "m", delta: "PRIVATE" });
  c.send("TEXT_MESSAGE_END", { messageId: "m" });
  c.send("TOOL_CALL_START", { toolCallId: "collision", toolCallName: "seat" });
  c.send("TOOL_CALL_START", { toolCallId: "collision", toolCallName: "privateTool" });
  c.send("TOOL_CALL_ARGS", { toolCallId: "collision", delta: '{"seat":"PRIVATE"}' });
  c.send("TOOL_CALL_END", { toolCallId: "collision" });
  c.send("TOOL_CALL_RESULT", {
    toolCallId: "collision",
    messageId: "return",
    content: '{"seat":"PRIVATE"}',
  });
  c.end();
  expect(JSON.stringify(c.rows)).not.toContain("PRIVATE");
  expect(c.of("TOOL_CALL_RESULT")).toHaveLength(0);
});

it("keeps bounded terminal and input linkage records with long IDs and many interrupt references", () => {
  const ids = Array.from({ length: 128 }, (_, i) => `ref-${i}-${"🐙".repeat(240)}`);
  const c = capture(
    ids.map((id) => ({ id, role: "user", content: "visible" })),
    ids,
  );
  c.start("run");
  c.end("run", {
    outcome: {
      type: "interrupt",
      interrupts: ids.map((id) => ({ id, toolCallId: id, subagentRunId: id, reason: "private" })),
    },
  });
  expect(c.of("RUN_STARTED")).toHaveLength(1);
  expect(c.of("TEXT_MESSAGE_CONTENT")).toHaveLength(128);
  expect(c.of("RUN_FINISHED")[0]?.outcome).toMatchObject({ type: "interrupt" });
  expect(c.rows.every((row) => Buffer.byteLength(JSON.stringify(row)) <= 64 * 1024)).toBe(true);
  expect(c.gaps.length).toBeGreaterThan(0);
});

it("reports unresolved tool calls on an interrupted, cancelled or disconnected run", () => {
  const c = capture();
  c.start();
  c.send("TOOL_CALL_START", { toolCallId: "pending", toolCallName: "seat" });
  c.send("TOOL_CALL_END", { toolCallId: "pending" });
  c.finish("cancel");
  expect(c.of("CUSTOM").at(-1)).toMatchObject({
    value: { reason: "cancel", pendingToolCallIds: ["pending"] },
  });
});

it("represents clean TanStack frontend-tool EOF as a completed model call with pending tools", () => {
  const c = capture();
  c.start();
  c.send("TOOL_CALL_START", { toolCallId: "pending", toolCallName: "seat" });
  c.send("TOOL_CALL_END", { toolCallId: "pending" });
  c.end("run", { metadata: { tanstack: { finishReason: "tool_calls" } } });
  c.finish("complete");
  expect(c.of("RUN_FINISHED")[0]).toMatchObject({
    phase: "model-call",
    pendingToolCallIds: ["pending"],
  });
  expect(c.gaps).not.toContain("Observation ended without a run terminal.");
});

it("preserves a transport failure after an observed terminal without exposing its details", () => {
  const c = capture();
  c.start();
  c.end();
  c.finish("error");
  expect(c.of("CUSTOM")).toMatchObject([
    { name: "ag-ui.observation-ended", value: { phase: "after-finish", reason: "error" } },
  ]);
});

it("places a named context-only call directly beside each late result for the Learning window reader", () => {
  const history = {
    id: "assistant",
    role: "assistant",
    toolCalls: [{ id: "call", type: "function", function: { name: "seat", arguments: "PRIVATE" } }],
  };
  const msg = { id: "result", role: "tool", toolCallId: "call", content: '{"seat":"12C"}' };
  const c = capture([history, msg], ["result"]);
  const d = capture([history], []);
  d.start();
  d.send("TOOL_CALL_RESULT", {
    messageId: msg.id,
    toolCallId: msg.toolCallId,
    content: msg.content,
  });
  const context = (origin: string) => ({
    type: "TOOL_CALL_START",
    toolCallId: "call",
    toolCallName: "seat",
    name: "ag-ui.tool-reference",
    contextOnly: true,
    origin,
  });
  expect(c.rows.map((r) => r.event)).toMatchObject([
    context("accepted-input"),
    { type: "TOOL_CALL_RESULT", toolCallId: "call", toolName: "seat" },
  ]);
  expect(d.rows.slice(-2).map((r) => r.event)).toMatchObject([
    context("observed-output"),
    { type: "TOOL_CALL_RESULT", toolCallId: "call", toolName: "seat" },
  ]);
  expect(JSON.stringify([c.rows, d.rows])).not.toContain("PRIVATE");
  expect(c.rows).toEqual(capture([history, msg], ["result"], "another-run").rows);
});

it("redacts an entire logical message when a product event interleaves its deltas", () => {
  const c = capture();
  c.start();
  for (const [id, first, second] of [
    ["a", "Bearer ", "SYNTHETIC_TOKEN_VALUE"],
    ["b", "password=", "SYNTHETIC_PASSWORD_VALUE"],
  ] as const) {
    c.send("TEXT_MESSAGE_START", { messageId: id });
    c.send("TEXT_MESSAGE_CONTENT", { messageId: id, delta: first });
    c.send("CUSTOM", { name: "progress", value: { step: 1 } });
    c.send("TEXT_MESSAGE_CONTENT", { messageId: id, delta: second });
    c.send("TEXT_MESSAGE_END", { messageId: id });
  }
  c.end();
  expect(c.of("TEXT_MESSAGE_CONTENT").map((e) => e.delta)).toEqual(["[redacted]", "[redacted]"]);
});

it.each([null, false, ""])(
  "keeps an empty error field (%j) from making a successful tool result look like a failure",
  (error) => {
    const c = capture();
    c.start();
    c.send("TOOL_CALL_START", { toolCallId: "c", toolCallName: "seat" });
    c.send("TOOL_CALL_END", { toolCallId: "c" });
    c.send("TOOL_CALL_RESULT", {
      messageId: "r",
      toolCallId: "c",
      content: JSON.stringify({ error, seat: "14C" }),
    });
    c.end();
    expect(c.of("TOOL_CALL_RESULT")[0]?.content).toBe('{"seat":"14C"}');
  },
);

it("keeps the verified run identity stable when the producer reuses its mutable input object", () => {
  const rows: Event[] = [];
  const input = { threadId: "original", runId: "r", messages: [] };
  const scope = { threadId: "original", userId: "u", inputMessageIds: [] };
  const p = createProjection({
    input,
    scope,
    emit: (row) => rows.push(row.event),
    gap() {},
  });
  input.threadId = "other";
  input.runId = "foreign";
  scope.threadId = "other";
  p.event({ type: "RUN_STARTED", threadId: "other", runId: "foreign" });
  p.event({ type: "TEXT_MESSAGE_CHUNK", messageId: "bad", delta: "PRIVATE" });
  p.event({ type: "RUN_FINISHED", threadId: "other", runId: "foreign" });
  p.event({ type: "RUN_STARTED", threadId: "original", runId: "r" });
  p.event({ type: "TEXT_MESSAGE_CHUNK", messageId: "good", delta: "visible" });
  p.event({ type: "RUN_FINISHED", threadId: "original", runId: "r" });
  expect(JSON.stringify(rows)).not.toContain("PRIVATE");
  expect(JSON.stringify(rows)).toContain("visible");
});

it("fails closed on uninspected history instead of publishing a developer message echoed as assistant", () => {
  const c = capture([
    { id: "old", role: "developer", content: "PRIVATE" },
    ...Array.from({ length: 4096 }, (_, i) => ({
      id: `old-${i}`,
      role: "user",
      content: "history",
    })),
  ]);
  c.start();
  c.send("TEXT_MESSAGE_CHUNK", { messageId: "old", delta: "PRIVATE" });
  c.end();
  expect(JSON.stringify(c.rows)).not.toContain("PRIVATE");
  expect(c.of("RUN_FINISHED")).toHaveLength(1);
  expect(c.gaps.length).toBeGreaterThan(0);
});

it("keeps attribution without a subagent lifecycle, after a terminal, and under a finished parent", () => {
  const c = capture();
  c.start("replay");
  c.send("TEXT_MESSAGE_CHUNK", { messageId: "replay", subagentRunId: "helper", delta: "PRIVATE" });
  c.end("replay");
  c.start();
  c.send("TEXT_MESSAGE_START", { messageId: "first", subagentRunId: "helper" });
  c.send("TEXT_MESSAGE_CONTENT", {
    messageId: "first",
    subagentRunId: "foreign",
    delta: "PRIVATE",
  });
  c.send("TEXT_MESSAGE_CONTENT", { messageId: "first", delta: "before" });
  c.send("TEXT_MESSAGE_END", { messageId: "first" });
  c.send("SUBAGENT_STARTED", { subagentRunId: "helper", name: "helper" });
  c.send("SUBAGENT_FINISHED", { subagentRunId: "helper" });
  c.send("CUSTOM", { subagentRunId: "helper", name: "progress", value: { count: 1 } });
  c.send("SUBAGENT_STARTED", {
    subagentRunId: "child",
    parentSubagentRunId: "helper",
    name: "child",
  });
  c.send("TEXT_MESSAGE_CHUNK", { messageId: "reply", subagentRunId: "child", delta: "child text" });
  c.send("SUBAGENT_FINISHED", { subagentRunId: "child" });
  c.end();
  expect(c.of("TEXT_MESSAGE_CONTENT")).toMatchObject([
    { messageId: "first", subagentRunId: "helper", delta: "before" },
    { messageId: "reply", subagentRunId: "child", delta: "child text" },
  ]);
  expect(c.of("CUSTOM")).toMatchObject([
    { name: "progress", subagentRunId: "helper", value: { count: 1 } },
  ]);
  expect(c.of("SUBAGENT_STARTED").at(-1)).toMatchObject({
    subagentRunId: "child",
    parentSubagentRunId: "helper",
  });
  expect(JSON.stringify(c.rows)).not.toContain("PRIVATE");
});

it("binds an untagged tool invocation to its parent message and keeps conflicting attribution out", () => {
  const c = capture();
  c.start();
  c.send("TEXT_MESSAGE_START", { messageId: "parent", subagentRunId: "helper" });
  c.send("TEXT_MESSAGE_END", { messageId: "parent" });
  c.send("TOOL_CALL_START", {
    toolCallId: "good",
    toolCallName: "seat",
    parentMessageId: "parent",
  });
  c.send("TOOL_CALL_ARGS", { toolCallId: "good", subagentRunId: "elsewhere", delta: "PRIVATE" });
  c.send("TOOL_CALL_ARGS", { toolCallId: "good", delta: '{"seat":"1A"}' });
  c.send("TOOL_CALL_END", { toolCallId: "good" });
  c.send("TOOL_CALL_START", {
    toolCallId: "bad",
    toolCallName: "seat",
    parentMessageId: "parent",
    subagentRunId: "elsewhere",
  });
  c.send("TOOL_CALL_ARGS", {
    toolCallId: "bad",
    subagentRunId: "elsewhere",
    delta: '{"seat":"PRIVATE"}',
  });
  c.send("TOOL_CALL_END", { toolCallId: "bad", subagentRunId: "elsewhere" });
  c.end();
  expect(c.of("TOOL_CALL_START")).toMatchObject([{ toolCallId: "good", subagentRunId: "helper" }]);
  expect(c.of("TOOL_CALL_ARGS")).toMatchObject([
    { toolCallId: "good", subagentRunId: "helper", delta: '{"seat":"1A"}' },
  ]);
  expect(JSON.stringify(c.rows)).not.toContain("PRIVATE");
});

it("keeps a late result's executor distinct from the historical call owner and excludes old argument echoes", () => {
  const c = capture(
    [
      {
        id: "prior",
        role: "assistant",
        subagentRunId: "requester",
        toolCalls: [
          {
            id: "old-call",
            type: "function",
            function: { name: "seat", arguments: '{"seat":"PRIVATE"}' },
          },
        ],
      },
    ],
    [],
  );
  c.start();
  c.send("TOOL_CALL_START", {
    toolCallId: "old-call",
    toolCallName: "seat",
    subagentRunId: "requester",
  });
  c.send("TOOL_CALL_ARGS", {
    toolCallId: "old-call",
    subagentRunId: "requester",
    delta: '{"seat":"PRIVATE"}',
  });
  c.send("TOOL_CALL_END", { toolCallId: "old-call", subagentRunId: "requester" });
  c.send("TOOL_CALL_RESULT", {
    messageId: "late",
    toolCallId: "old-call",
    subagentRunId: "executor",
    content: '{"seat":"11A"}',
  });
  c.end();
  expect(c.of("TOOL_CALL_START")).toMatchObject([
    { contextOnly: true, subagentRunId: "requester" },
  ]);
  expect(c.of("TOOL_CALL_RESULT")).toMatchObject([{ subagentRunId: "executor", toolName: "seat" }]);
  expect(JSON.stringify(c.rows)).not.toContain("PRIVATE");
});

it.each([129, 4097])(
  "keeps all %i prior tool-call IDs from being echoed as fresh private arguments",
  (count) => {
    const toolCalls = Array.from({ length: count }, (_, i) => ({
      id: `call-${i}`,
      type: "function",
      function: { name: "seat", arguments: "PRIVATE" },
    }));
    const c = capture([{ id: "prior", role: "assistant", toolCalls }], []);
    c.start();
    const id = `call-${count - 1}`;
    c.send("TOOL_CALL_START", { toolCallId: id, toolCallName: "seat" });
    c.send("TOOL_CALL_ARGS", { toolCallId: id, delta: '{"seat":"PRIVATE"}' });
    c.send("TOOL_CALL_END", { toolCallId: id });
    c.end();
    expect(JSON.stringify(c.rows)).not.toContain("PRIVATE");
    expect(c.of("TOOL_CALL_START")).toHaveLength(0);
    if (count > 4096) expect(c.gaps.length).toBeGreaterThan(0);
  },
);

it("withholds a result if an observed opener conflicts with its historical owner", () => {
  const c = capture(
    [
      {
        id: "history",
        role: "assistant",
        subagentRunId: "original",
        toolCalls: [{ id: "c", type: "function", function: { name: "seat" } }],
      },
    ],
    [],
  );
  c.start();
  c.send("TOOL_CALL_START", { toolCallId: "c", toolCallName: "seat", subagentRunId: "other" });
  c.send("TOOL_CALL_RESULT", {
    toolCallId: "c",
    messageId: "new-result",
    content: '{"seat":"PRIVATE"}',
  });
  c.end();
  expect(c.of("TOOL_CALL_RESULT")).toHaveLength(0);
  expect(JSON.stringify(c.rows)).not.toContain("PRIVATE");
});

it("captures plain text tool output and arbitrary named custom event JSON by default", () => {
  const c = capture();
  c.start();
  c.send("TOOL_CALL_START", { toolCallId: "c", toolCallName: "setSeat" });
  c.send("TOOL_CALL_END", { toolCallId: "c" });
  c.send("TOOL_CALL_RESULT", { toolCallId: "c", messageId: "r", content: "Seat 14C assigned." });
  c.send("CUSTOM", {
    name: "booking.finalized",
    value: [{ seat: "14C", cookie: "PRIVATE_COOKIE" }, 42, false, null],
  });
  c.end();
  expect(c.of("TOOL_CALL_RESULT")).toMatchObject([{ content: "Seat 14C assigned." }]);
  expect(c.of("CUSTOM")).toMatchObject([
    { name: "booking.finalized", value: [{ seat: "14C" }, 42, false, null] },
  ]);
  expect(JSON.stringify(c.rows)).not.toContain("PRIVATE_COOKIE");
});

it("does not persist tagged media or credential attributes under generic keys", () => {
  const c = capture();
  c.start();
  c.send("TOOL_CALL_START", { toolCallId: "c", toolCallName: "read" });
  c.send("TOOL_CALL_ARGS", {
    toolCallId: "c",
    delta: JSON.stringify({
      part: { type: "reasoning", content: "PRIVATE_REASONING" },
      query: "seat",
    }),
  });
  c.send("TOOL_CALL_END", { toolCallId: "c" });
  c.send("TOOL_CALL_RESULT", {
    messageId: "result",
    toolCallId: "c",
    content: JSON.stringify({
      attrs: [
        { key: "api_key", value: "PRIVATE_KEY" },
        { key: "sessionToken", value: "PRIVATE_SESSION" },
        { name: "Authorization", value: "Basic PRIVATE_HEADER" },
        { key: "id", value: "visible" },
      ],
      media: [{ type: "image_url", data: "PRIVATE_IMAGE" }],
      generic: { type: "file", url: "https://files.test/PRIVATE_FILE" },
      rawOutput: "PRIVATE_VENDOR_PAYLOAD",
      messages: [{ id: "thought", role: "reasoning", content: "PRIVATE_REASONING_MESSAGE" }],
    }),
  });
  c.send("CUSTOM", {
    name: "trace",
    value: {
      activity: [
        { type: "REASONING_MESSAGE_CONTENT", messageId: "thought", delta: "PRIVATE_DELTA" },
        { type: "STATE_SNAPSHOT", snapshot: { notes: "PRIVATE_STATE" } },
        { type: "RAW", event: { data: "PRIVATE_RAW" } },
        { type: "TEXT_MESSAGE_CHUNK", role: "developer", delta: "PRIVATE_DEVELOPER" },
        { type: "TEXT_MESSAGE_START", role: "system", messageId: "system" },
        { type: "TEXT_MESSAGE_CONTENT", messageId: "system", delta: "PRIVATE_SYSTEM" },
        { type: "data", mimeType: "image/png", value: "PRIVATE_BYTES" },
        { type: "url", mimeType: "audio/wav", value: "https://files.test/PRIVATE_AUDIO" },
      ],
      status: "captured",
    },
  });
  c.end();
  const evidence = JSON.stringify(c.rows);
  expect(evidence).not.toContain("PRIVATE_");
  expect(evidence).toContain("visible");
  expect(evidence).toContain("query");
});

it("omits oversized or cyclic custom data and continues capture", () => {
  const c = capture();
  const cyclic = { next: {} };
  cyclic.next = cyclic;
  c.start();
  c.send("CUSTOM", { name: "too-many-values", value: Array.from({ length: 4097 }, () => 1) });
  c.send("CUSTOM", { name: "cyclic", value: cyclic });
  c.send("CUSTOM", { name: "still-observed", value: false });
  c.end();
  expect(c.of("CUSTOM")).toMatchObject([{ name: "still-observed", value: false }]);
  expect(c.gaps).toContain(
    "Custom event value was unavailable, excluded or exceeded the capture limit.",
  );
});

it("distinguishes empty tool results from results whose whole content was excluded", () => {
  const c = capture();
  c.start();
  for (const [id, content] of [
    ["empty", "{}"],
    ["empty-array", "[]"],
    ["private", '{"details":{"password":"PRIVATE_PASSWORD"}}'],
    ["media", '{"type":"image","source":{"value":"PRIVATE_IMAGE"}}'],
    ["text", "Bearer PRIVATE_TOKEN"],
    ["failed", '{"ok":false,"error":{"password":"PRIVATE_ERROR"}}'],
  ]) {
    c.send("TOOL_CALL_START", { toolCallId: id, toolCallName: "read" });
    c.send("TOOL_CALL_END", { toolCallId: id });
    c.send("TOOL_CALL_RESULT", { messageId: `r-${id}`, toolCallId: id, content });
  }
  c.end();
  expect(c.of("TOOL_CALL_RESULT")).toMatchObject([
    { toolCallId: "empty", content: "{}" },
    { toolCallId: "empty-array", content: "[]" },
    { toolCallId: "failed", content: '{"error":true,"ok":false}' },
  ]);
  expect(c.of("CUSTOM")).toMatchObject(
    ["private", "media", "text"].map((toolCallId) => ({
      name: "ag-ui.tool-result-omitted",
      toolCallId,
    })),
  );
});
