import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import type { EvidenceBatch } from "@learning-sdk/server";

const FILE_BYTES = 1024 * 1024;
const EVENT_BYTES = 64 * 1024;
const FILE_EVENTS = 4096;
type BatchScope = Pick<EvidenceBatch, "sourceId" | "userId" | "trajectoryId">;
export interface EvidenceRow {
  id: string;
  event: Record<string, unknown>;
}

export function trajectoryIdFor(
  source: string,
  tenant: string | undefined,
  user: string,
  thread: string,
) {
  const identity = JSON.stringify([1, source, tenant ?? null, user, thread]);
  return `agui-${createHash("sha256").update(identity).digest("hex")}`;
}

/** Holds one bounded file. Only sanitized rows and fixed omission descriptions reach this writer. */
export function createBatchWriter(
  scope: BatchScope,
  enqueue: (batch: EvidenceBatch) => void,
  intervalMs: number,
) {
  const records = new Map<string, string>();
  const gaps = new Set<string>();
  const starts = new Set<string>();
  let bytes = 2; // JSON array brackets
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  function checkpoint() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (!records.size) return;
    const batch: EvidenceBatch = {
      ...scope,
      batchId: randomUUID(),
      format: "ag-ui",
      content: `[${[...records.values()].join(",")}]`,
      ...(gaps.size ? { gaps: [...gaps] } : {}),
    };
    records.clear();
    starts.clear();
    gaps.clear();
    bytes = 2;
    enqueue(batch);
  }
  function gap(reason: string) {
    if (!closed && gaps.size < 64) gaps.add(reason.slice(0, 256));
  }
  function emit(row: EvidenceRow) {
    if (closed) return;
    const line = JSON.stringify(row);
    const length = Buffer.byteLength(line);
    if (length > EVENT_BYTES) {
      gap("Projected event exceeds 64 KiB.");
      return;
    }
    const existing = records.get(row.id);
    if (existing !== undefined) {
      if (existing !== line) gap("Conflicting projected event ID.");
      return;
    }
    const e = row.event;
    const text = e.type === "TEXT_MESSAGE_START" || e.type === "TEXT_MESSAGE_CONTENT";
    // A tool result is owned by its executor; the referenced call belongs to its opener.
    const startOwner = e.type === "TOOL_CALL_RESULT" ? e.toolCallSubagentRunId : e.subagentRunId;
    const key = JSON.stringify([
      e.runId,
      startOwner,
      text ? "text" : "tool",
      text ? e.messageId : e.toolCallId,
    ]);
    const start = e.type === "TEXT_MESSAGE_START" || e.type === "TOOL_CALL_START";
    const needsStart =
      (e.type === "TEXT_MESSAGE_CONTENT" && typeof e.role === "string") ||
      ((e.type === "TOOL_CALL_ARGS" || e.type === "TOOL_CALL_RESULT") &&
        typeof e.toolName === "string");
    // Reserve room for a normal message/call group. A timer or an interleaved long run can
    // still split it. The reader resolves roles and tool names from START rows in its window.
    if (
      (start && (records.size > FILE_EVENTS - 4 || bytes > FILE_BYTES - EVENT_BYTES - 8192)) ||
      records.size >= FILE_EVENTS ||
      bytes + length + (records.size ? 1 : 0) > FILE_BYTES
    )
      checkpoint();
    if (needsStart && !starts.has(key)) {
      const contextId = `ref-${row.id}`;
      const context = JSON.stringify({
        id: contextId,
        event: {
          ...(text
            ? {
                type: "TEXT_MESSAGE_START",
                name: "ag-ui.message-reference",
                messageId: e.messageId,
                role: e.role,
              }
            : {
                type: "TOOL_CALL_START",
                name: "ag-ui.tool-reference",
                toolCallId: e.toolCallId,
                toolCallName: e.toolName,
              }),
          adapterVersion: e.adapterVersion,
          origin: e.origin,
          runId: e.runId,
          subagentRunId: startOwner,
          contextOnly: true,
        },
      });
      const contextBytes = Buffer.byteLength(context);
      if (records.size + 2 > FILE_EVENTS || bytes + contextBytes + length + 2 > FILE_BYTES)
        checkpoint();
      bytes += contextBytes + (records.size ? 1 : 0);
      records.set(contextId, context);
      starts.add(key);
    }
    if (start) starts.add(key);
    bytes += length + (records.size ? 1 : 0);
    records.set(row.id, line);
    if (!timer && intervalMs > 0) {
      timer = setTimeout(checkpoint, intervalMs);
      timer.unref();
    }
  }
  function discard() {
    closed = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    records.clear();
    starts.clear();
    gaps.clear();
  }
  function finish() {
    if (closed) return;
    // The evidence endpoint requires at least one record for a gap-only final checkpoint.
    if (!records.size && gaps.size)
      emit({ id: randomUUID(), event: { type: "CUSTOM", name: "ag-ui.capture-gap", value: {} } });
    checkpoint();
    discard();
  }
  return { emit, gap, finish, discard };
}
