import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  boundedReferences,
  type Fields,
  MAX_REFERENCES,
  object,
  type ProjectionPolicy,
  reference,
  runOutcome,
  selectScalar,
  visibleText,
} from "./projection-fields.js";
import { createRunStream, type Write, writeResult } from "./projection-stream.js";

export type { ProjectionPolicy, ProjectionScalar, RedactionContext } from "./projection-fields.js";

interface ProjectionOptions {
  input: { threadId: string; runId: string; messages: readonly unknown[] };
  scope: { userId: string; threadId: string; inputMessageIds: readonly string[] };
  policy: ProjectionPolicy;
  emit(row: { id: string; event: Fields }): void;
  gap(reason: string): void;
}

/** A run's output can be prefixed with a replay of older runs from the same thread. Content
 * events have no runId on the AG-UI wire, so only a matching lifecycle can establish a run. */
export function createProjection({ input, scope, policy, emit, gap }: ProjectionOptions) {
  type Run = {
    id: string;
    parent?: string;
    finishIndex: number;
    modelFinished: boolean;
    stream: ReturnType<typeof createRunStream>;
  };
  const allowed =
    reference(input.runId) && reference(input.threadId) && scope.threadId === input.threadId;
  const runs = new Map<string, Run>();
  const started = new Set<string>();
  const accepted = new Set<string>();
  const historyNames = new Map<string, string | undefined>();
  const inputIds: string[] = [];
  let current: Run | undefined;
  let replay = false;
  let ended = false;
  let terminal: "finished" | "error" | undefined;
  let errorIndex = 0;

  function writer(runId?: string): Write {
    return (type, entity, fields, part = 0) => {
      const origin = runId ? "observed-output" : "accepted-input";
      // Accepted message IDs span run attempts. Including the current run in their bytes would
      // make the evidence index reject a replay of the same input as an edit.
      const tuple = [
        1,
        scope.userId,
        scope.threadId,
        origin,
        runId ?? null,
        entity,
        type,
        fields.name ?? null,
        part,
      ];
      const id = `agui-${createHash("sha256").update(JSON.stringify(tuple)).digest("hex")}`;
      const event = { type, adapterVersion: 1, origin, ...(runId && { runId }), ...fields };
      const row = { id, event };
      if (Buffer.byteLength(JSON.stringify(row)) > 64 * 1024)
        gap("Projected event exceeded 64 KiB.");
      else emit(row);
    };
  }

  function captureInput() {
    const requested = new Set(
      scope.inputMessageIds
        .slice(0, MAX_REFERENCES)
        .map(reference)
        .filter((id): id is string => !!id),
    );
    if (scope.inputMessageIds.length > MAX_REFERENCES)
      gap("Accepted message IDs exceeded the capture limit.");
    const messages = input.messages.slice(-4096);
    if (messages.length < input.messages.length) gap("Input history lookback was limited.");
    // Resolve only identity from assistant history. Never read historical arguments or text.
    for (const msg of [...messages].reverse()) {
      if (!object(msg) || msg.role !== "assistant" || !Array.isArray(msg.toolCalls)) continue;
      for (const call of msg.toolCalls.slice(0, MAX_REFERENCES)) {
        if (!object(call) || call.type !== "function" || !object(call.function)) continue;
        const id = reference(call.id);
        const name = reference(call.function.name);
        if (!id || !name) continue;
        if (historyNames.has(id)) {
          if (historyNames.get(id) !== name) historyNames.set(id, undefined);
        } else if (historyNames.size < MAX_REFERENCES) {
          historyNames.set(id, name);
        }
      }
    }
    const selected = new Map<string, Fields | undefined>();
    for (const msg of messages) {
      if (!object(msg)) continue;
      const id = reference(msg.id);
      if (!id) continue;
      accepted.add(id); // Output can echo prior messages without repeating their original roles.
      if (!requested.has(id)) continue;
      if (!selected.has(id)) {
        selected.set(id, msg);
        continue;
      }
      const previous = selected.get(id);
      if (!previous || previous === msg) continue;
      if (
        previous.role !== msg.role ||
        previous.toolCallId !== msg.toolCallId ||
        (typeof previous.error === "string") !== (typeof msg.error === "string") ||
        ((msg.role === "user" || msg.role === "tool") &&
          visibleText(previous.content) !== visibleText(msg.content))
      ) {
        selected.set(id, undefined);
        gap("Accepted message ID referred to conflicting messages.");
      }
    }
    const write = writer();
    for (const [id, msg] of selected) {
      requested.delete(id);
      if (!msg) continue;

      if (msg.role === "tool") {
        const call = reference(msg.toolCallId);
        if (call) {
          inputIds.push(id);
          writeResult(write, policy, gap, id, call, historyNames.get(call), msg.content, "", {
            errored: typeof msg.error === "string",
            fromHistory: true,
          });
        } else gap("Accepted tool result lacked a stable call reference.");
      }
      if (msg.role !== "user") continue;
      const text = visibleText(msg.content);
      if (!text) {
        gap("Accepted user message had no bounded text.");
        continue;
      }
      try {
        const delta = selectScalar(text, { kind: "text", role: "user" }, policy);
        if (typeof delta !== "string" || !delta) continue;
        inputIds.push(id);
        write("TEXT_MESSAGE_START", id, { messageId: id, role: "user" });
        write("TEXT_MESSAGE_CONTENT", id, { messageId: id, role: "user", delta });
        write("TEXT_MESSAGE_END", id, { messageId: id });
      } catch {
        gap("Host redaction failed.");
      }
    }
    if (requested.size) gap("Accepted message reference was absent from bounded input history.");
  }

  if (allowed) captureInput();

  function event(raw: unknown) {
    if (!allowed || ended || !object(raw)) return;
    const type = raw.type;
    const id = reference(raw.runId);
    const parent = reference(raw.parentRunId);
    const time =
      typeof raw.timestamp === "number" && Number.isFinite(raw.timestamp)
        ? { timestamp: raw.timestamp }
        : {};
    if (type === "RUN_STARTED") {
      current?.stream.boundary();
      current = undefined;
      replay = true;
      if (
        !id ||
        raw.threadId !== input.threadId ||
        (id !== input.runId && !(parent && started.has(parent)))
      )
        return;
      if (started.has(id) || started.size >= 16) {
        gap("Run start was repeated or exceeded the capture limit.");
        return;
      }
      replay = false;
      started.add(id);
      const write = writer(id);
      current = {
        id,
        parent,
        finishIndex: 0,
        modelFinished: false,
        stream: createRunStream(write, policy, gap, accepted, historyNames),
      };
      runs.set(id, current);
      write(type, id, {
        threadId: input.threadId,
        ...(parent && { parentRunId: parent }),
        ...(id === input.runId &&
          inputIds.length && { inputMessageIds: boundedReferences(inputIds, gap) }),
        ...time,
      });
      return;
    }
    if (type === "RUN_FINISHED") {
      if (!id || raw.threadId !== input.threadId) return;
      const run = runs.get(id);
      if (!run) return;
      // TanStack AI closes each model call inside a tool loop, then sends the result and
      // assistant continuation under the same run ID. Only this documented scalar is selected.
      const tanstack = object(raw.metadata) ? raw.metadata.tanstack : undefined;
      if (object(tanstack) && tanstack.finishReason === "tool_calls" && raw.outcome === undefined) {
        run.stream.modelBoundary();
        run.modelFinished = true;
        writer(id)(
          type,
          id,
          {
            threadId: input.threadId,
            phase: "model-call",
            finishReason: "tool_calls",
            ...run.stream.pending(),
            ...time,
          },
          run.finishIndex++,
        );
        return;
      }
      const outcome = runOutcome(raw.outcome, gap);
      run.stream.close(outcome?.type === "interrupt" || outcome?.type === "cancelled");
      writer(id)(
        type,
        id,
        { threadId: input.threadId, ...(outcome && { outcome }), ...run.stream.pending(), ...time },
        run.finishIndex,
      );
      runs.delete(id);
      if (id === input.runId) terminal = "finished";
      if (current === run) current = run.parent ? runs.get(run.parent) : undefined;
      return;
    }
    if (replay) return;
    if (
      (raw.threadId !== undefined && raw.threadId !== input.threadId) ||
      (raw.runId !== undefined && raw.runId !== (current?.id ?? input.runId))
    ) {
      gap("Output carried conflicting run or thread attribution.");
      return;
    }
    if (type === "RUN_ERROR") {
      const runId = current?.id ?? input.runId;
      const phase = current
        ? "active"
        : terminal === "finished"
          ? "after-finish"
          : !started.has(input.runId)
            ? "before-start"
            : "after-error";
      current?.stream.close(true);
      writer(runId)(type, runId, { phase, ...current?.stream.pending(), ...time }, errorIndex++);
      if (runId === input.runId) terminal = "error";
      runs.delete(runId);
      current = current?.parent ? runs.get(current.parent) : undefined;
      return;
    }
    if (current) {
      current.modelFinished = false;
      current.stream.handle(raw);
    }
  }

  function finish(reason: "complete" | "error" | "cancel") {
    if (!allowed || ended) return;
    ended = true;
    for (const run of runs.values()) {
      run.stream.close(true);
      if (reason === "complete" && run.modelFinished) {
        if (run.id === input.runId) terminal = "finished";
        continue;
      }
      writer(run.id)("CUSTOM", "observation-ended", {
        name: "ag-ui.observation-ended",
        value: { reason, ...run.stream.pending() },
      });
      gap("Observation ended without a run terminal.");
    }
    if (!started.has(input.runId) && !terminal) {
      writer(input.runId)("CUSTOM", "observation-ended", {
        name: "ag-ui.observation-ended",
        value: { reason, phase: "before-start" },
      });
      gap("Observation ended without a run terminal.");
    } else if (!runs.size && terminal === "finished" && reason === "error") {
      writer(input.runId)("CUSTOM", "observation-ended", {
        name: "ag-ui.observation-ended",
        value: { reason, phase: "after-finish" },
      });
    }
    runs.clear();
  }
  return { event, finish };
}
