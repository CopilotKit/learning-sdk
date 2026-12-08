import type { MiddlewareFunction } from "@ag-ui/client";
import { LearningError } from "@learning-sdk/server";
import { defer, finalize, tap } from "rxjs";
import { createAdmissions } from "./admissions.js";
import { createBatchWriter, trajectoryIdFor } from "./batches.js";
import { createDelivery, type DeliveryOptions } from "./delivery.js";
import { createProjection, type ProjectionPolicy } from "./projection.js";
import { reference } from "./projection-fields.js";

export type { DeliveryDiagnostic, EvidenceOutbox, OutboxDisposition } from "./delivery.js";
export type { ProjectionPolicy, ProjectionScalar, RedactionContext } from "./projection.js";

export interface AgUiCaptureOptions extends DeliveryOptions {
  sourceId: string;
  policy?: ProjectionPolicy;
  /** Checkpoint buffered evidence during long runs. Zero flushes only at size or run boundaries. */
  checkpointIntervalMs?: number;
}

export interface CaptureScope {
  /** The account from the server's verified session. */
  userId: string;
  /** The external thread this account is authorized to share. */
  threadId: string;
  /** Optional application tenant for stores whose conversation IDs are tenant-local. */
  tenantId?: string;
  /** IDs of new user messages or frontend tool results explicitly admitted for this turn. */
  inputMessageIds: readonly string[];
}

export interface CaptureInput {
  threadId: string;
  runId: string;
  messages: readonly unknown[];
}

export interface AgUiCapture {
  /** Install once on the server-owned agent for an authorized turn. */
  middleware(scope: CaptureScope): MiddlewareFunction;
  /** Observe decoded events before the host encodes or serves them. */
  observe<T>(
    turn: CaptureScope & { input: CaptureInput; events: AsyncIterable<T> },
  ): AsyncIterable<T>;
  /** Wait for queued attempts. Call after stream teardown to include the final batch. */
  flush(): Promise<void>;
  /** Stop active capture for the subject and purge pending batches. The host controls future admission. */
  purge(userId: string): Promise<void>;
}

interface Observation {
  event(value: unknown): void;
  finish(reason: "complete" | "cancel" | "error"): void;
}
const disabled: Observation = { event() {}, finish() {} };

function validId(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    !/[\p{Cc}\p{Cs}]/u.test(value)
  );
}

/** A server-side observer. A failed capture never changes what the agent's caller receives. */
export function createAgUiCapture(options: AgUiCaptureOptions): AgUiCapture {
  const sourceId = options?.sourceId;
  const interval = options?.checkpointIntervalMs ?? 30_000;
  if (
    typeof sourceId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(sourceId) ||
    /^(?:(?:recording|desktop|live):|threads$)/u.test(sourceId) ||
    !options?.learning?.evidence ||
    typeof options.learning.evidence.submit !== "function" ||
    !Number.isSafeInteger(interval) ||
    interval < 0 ||
    interval > 2_147_483_647
  )
    throw new LearningError("INVALID_CONFIG");
  const delivery = createDelivery(options);
  const active = new Map<string, Set<() => void>>();
  const purging = new Map<string, Promise<void>>();

  const admissions = createAdmissions();
  function admit(scope: CaptureScope): (input: CaptureInput) => Observation {
    if (
      !scope ||
      !validId(scope.userId, 1024) ||
      !reference(scope.threadId) ||
      (scope.tenantId !== undefined && !validId(scope.tenantId, 1024)) ||
      !Array.isArray(scope.inputMessageIds) ||
      scope.inputMessageIds.length > 4096 ||
      !scope.inputMessageIds.every((id) => reference(id))
    ) {
      delivery.report("scope_mismatch");
      return () => disabled;
    }
    const pinned = { ...scope, inputMessageIds: [...scope.inputMessageIds] };
    if (purging.has(pinned.userId)) return () => disabled;
    const admission = admissions.forSubject(pinned.userId);
    return (input) => (admission.valid ? start(input, pinned) : disabled);
  }

  function start(input: CaptureInput, scope: CaptureScope): Observation {
    try {
      if (
        !input ||
        input.threadId !== scope.threadId ||
        !reference(input.runId) ||
        !Array.isArray(input.messages)
      ) {
        delivery.report("scope_mismatch");
        return disabled;
      }
      const userId = scope.userId;
      if (purging.has(userId)) return disabled;
      const trajectoryId = trajectoryIdFor(sourceId, scope.tenantId, userId, scope.threadId);
      const writer = createBatchWriter(
        { sourceId, userId, trajectoryId },
        delivery.enqueue,
        interval,
      );
      let projection: ReturnType<typeof createProjection> | undefined;
      const runs = active.get(userId) ?? new Set<() => void>();
      function detach() {
        projection = undefined;
        writer.discard();
        runs.delete(detach);
        if (!runs.size && active.get(userId) === runs) active.delete(userId);
      }
      runs.add(detach);
      active.set(userId, runs);
      try {
        projection = createProjection({
          // Pin identity before passing control to the application-owned producer.
          input: { threadId: scope.threadId, runId: input.runId, messages: input.messages },
          scope: { userId, threadId: scope.threadId, inputMessageIds: scope.inputMessageIds },
          policy: options.policy ?? {},
          emit: writer.emit,
          gap: writer.gap,
        });
      } catch {
        detach();
        delivery.report("capture_failed");
        return disabled;
      }
      return {
        event(value) {
          try {
            projection?.event(value);
          } catch {
            writer.gap("Capture stopped after an invalid event.");
            try {
              writer.finish();
            } catch {
              // A capture failure must also isolate errors during the last checkpoint.
            } finally {
              detach();
              delivery.report("capture_failed");
            }
          }
        },
        finish(reason) {
          if (!projection) return;
          try {
            projection.finish(reason);
            writer.finish();
          } catch {
            delivery.report("capture_failed");
          } finally {
            detach();
          }
        },
      };
    } catch {
      delivery.report("capture_failed");
      return disabled;
    }
  }
  function middleware(scope: CaptureScope): MiddlewareFunction {
    const begin = admit(scope);
    return (input, next) =>
      defer(() => {
        const run = begin(input);
        try {
          return next.run(input).pipe(
            tap({
              next: (value) => run.event(value),
              error: () => run.finish("error"),
              complete: () => run.finish("complete"),
            }),
            finalize(() => run.finish("cancel")),
          );
        } catch (error) {
          run.finish("error");
          throw error;
        }
      });
  }
  function observe<T>({
    input,
    events,
    ...scope
  }: CaptureScope & { input: CaptureInput; events: AsyncIterable<T> }): AsyncIterable<T> {
    const begin = admit(scope);
    const pinned = { threadId: input?.threadId, runId: input?.runId, messages: input?.messages };
    return {
      [Symbol.asyncIterator]() {
        const upstream = events[Symbol.asyncIterator]();
        const throwUpstream = upstream.throw?.bind(upstream);
        let run: Observation | undefined;
        let finished = false;
        const end = (reason: "complete" | "cancel" | "error") => {
          finished = true;
          run?.finish(reason);
        };
        async function observeResult(next: () => Promise<IteratorResult<T>>) {
          try {
            const result = await next();
            if (result.done) end("complete");
            else if (!finished) run?.event(result.value);
            return result;
          } catch (error) {
            end("error");
            throw error;
          }
        }
        return {
          next(...args: [] | [unknown]) {
            if (!finished) run ??= begin(pinned);
            return observeResult(() => upstream.next(...args));
          },
          async return(value?: unknown) {
            end("cancel");
            return upstream.return ? upstream.return(value) : { done: true as const, value };
          },
          ...(throwUpstream
            ? { throw: (error?: unknown) => observeResult(() => throwUpstream(error)) }
            : {}),
        };
      },
    };
  }
  function purge(userId: string): Promise<void> {
    if (!validId(userId, 1024)) throw new LearningError("INVALID_ARGUMENT");
    const pending = purging.get(userId);
    if (pending) return pending;
    admissions.revoke(userId);
    for (const discard of active.get(userId) ?? []) discard();
    const operation = delivery.purge(userId).finally(() => purging.delete(userId));
    purging.set(userId, operation);
    return operation;
  }
  return { middleware, observe, flush: delivery.flush, purge };
}
