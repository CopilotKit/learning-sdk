import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  boundedReferences,
  type Fields,
  object,
  type ProjectionPolicy,
  reference,
  runOutcome,
} from "./projection-fields.js";
import { projectInput } from "./projection-input.js";
import { createRunStream, type Write } from "./projection-stream.js";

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
  const { runId: requestedRunId, threadId } = input;
  const { userId } = scope;
  if (!reference(requestedRunId) || !reference(threadId) || scope.threadId !== threadId) {
    gap("Run identity was invalid.");
    return { event(_value: unknown) {}, finish(_reason: "complete" | "error" | "cancel") {} };
  }
  const runs = new Map<string, Run>();
  const started = new Set<string>();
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
        userId,
        threadId,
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

  const { completeHistory, historyIds, historyCalls, inputIds } = projectInput(
    input.messages,
    scope.inputMessageIds,
    policy,
    writer(),
    gap,
  );

  function event(raw: unknown) {
    if (ended || !object(raw)) return;
    const type = raw.type;
    const id = reference(raw.runId);
    const parent = reference(raw.parentRunId);
    const time =
      typeof raw.timestamp === "number" && Number.isFinite(raw.timestamp)
        ? { timestamp: raw.timestamp }
        : {};
    if (type === "RUN_STARTED") {
      current?.stream.modelBoundary();
      current = undefined;
      replay = true;
      if (
        !id ||
        raw.threadId !== threadId ||
        (id !== requestedRunId && !(parent && started.has(parent)))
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
        stream: createRunStream(write, policy, gap, historyIds, historyCalls),
      };
      runs.set(id, current);
      write(type, id, {
        threadId,
        ...(parent && { parentRunId: parent }),
        ...(id === requestedRunId &&
          inputIds.length && { inputMessageIds: boundedReferences(inputIds, gap) }),
        ...time,
      });
      return;
    }
    if (type === "RUN_FINISHED") {
      if (!id || raw.threadId !== threadId) return;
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
            threadId,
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
        { threadId, ...(outcome && { outcome }), ...run.stream.pending(), ...time },
        run.finishIndex,
      );
      runs.delete(id);
      if (id === requestedRunId) terminal = "finished";
      if (current === run) current = run.parent ? runs.get(run.parent) : undefined;
      return;
    }
    if (replay) return;
    if (
      (raw.threadId !== undefined && raw.threadId !== threadId) ||
      (raw.runId !== undefined && raw.runId !== (current?.id ?? requestedRunId))
    ) {
      gap("Output carried conflicting run or thread attribution.");
      return;
    }
    if (type === "RUN_ERROR") {
      const runId = current?.id ?? requestedRunId;
      const phase = current
        ? "active"
        : terminal === "finished"
          ? "after-finish"
          : !started.has(requestedRunId)
            ? "before-start"
            : "after-error";
      current?.stream.close(true);
      writer(runId)(type, runId, { phase, ...current?.stream.pending(), ...time }, errorIndex++);
      if (runId === requestedRunId) terminal = "error";
      runs.delete(runId);
      current = current?.parent ? runs.get(current.parent) : undefined;
      return;
    }
    if (current) {
      current.modelFinished = false;
      if (completeHistory) current.stream.handle(raw);
    }
  }

  function finish(reason: "complete" | "error" | "cancel") {
    if (ended) return;
    ended = true;
    for (const run of runs.values()) {
      run.stream.close(true);
      if (reason === "complete" && run.modelFinished) {
        if (run.id === requestedRunId) terminal = "finished";
        continue;
      }
      writer(run.id)("CUSTOM", "observation-ended", {
        name: "ag-ui.observation-ended",
        value: { reason, ...run.stream.pending() },
      });
      gap("Observation ended without a run terminal.");
    }
    if (!started.has(requestedRunId) && !terminal) {
      writer(requestedRunId)("CUSTOM", "observation-ended", {
        name: "ag-ui.observation-ended",
        value: { reason, phase: "before-start" },
      });
      gap("Observation ended without a run terminal.");
    } else if (!runs.size && terminal === "finished" && reason === "error") {
      writer(requestedRunId)("CUSTOM", "observation-ended", {
        name: "ag-ui.observation-ended",
        value: { reason, phase: "after-finish" },
      });
    }
    runs.clear();
  }
  return { event, finish };
}
