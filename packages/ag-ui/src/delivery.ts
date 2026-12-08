import { Buffer } from "node:buffer";
import { type EvidenceBatch, type EvidenceReceipt, LearningError } from "@learning-sdk/server";

export type CaptureDiagnosticCode = "capture_failed" | "scope_mismatch";

export interface DeliveryDiagnostic {
  code:
    | CaptureDiagnosticCode
    | "queue_full"
    | "retry_exhausted"
    | "delivery_rejected"
    | "access_denied"
    | "outbox_failed"
    | "purged";
  /** Batches held in this process, including in-flight writes. */
  queueDepth: number;
  /** Number of batches lost in this operation. */
  droppedBatches: number;
}

export type OutboxDisposition = "acknowledge" | "discard" | "retry";

/** Host-owned durable storage scoped to this Learning Project and source. */
export interface EvidenceOutbox {
  /** Persist the complete, redacted batch under its original ID before resolving. */
  append(batch: EvidenceBatch): Promise<void>;
  /**
   * Lease a finite snapshot in FIFO order per trajectory, including entries left after a restart.
   * Remove acknowledged and discarded entries. On retry, keep the entry and stop that
   * trajectory until another drain. Coordinate concurrent workers and recover expired leases.
   */
  drain(deliver: (batch: EvidenceBatch) => Promise<OutboxDisposition>): Promise<void>;
  /** Delete this subject's rows and serialize with outstanding claims across workers. */
  purge(userId: string): Promise<void>;
}

export interface DeliveryOptions {
  outbox?: EvidenceOutbox;
  learning: { evidence: { submit(batch: EvidenceBatch): Promise<EvidenceReceipt> } };
  /** Local queue limits include in-flight batches. Defaults to 32 batches and 8 MiB. */
  maxPendingBatches?: number;
  maxPendingBytes?: number;
  /** Total tries per delivery, including the first. Defaults to three. */
  maxAttempts?: number;
  /** Initial exponential backoff in milliseconds. Defaults to 250, capped at ten seconds. */
  retryDelayMs?: number;
  onError?(diagnostic: DeliveryDiagnostic): void;
  onReceipt?(receipt: EvidenceReceipt): void;
}

function limit(name: string, value: number, minimum: number) {
  if (!Number.isSafeInteger(value) || value < minimum)
    throw new LearningError("INVALID_CONFIG", {
      detail: `${name} must be a safe integer of at least ${minimum}.`,
    });
  return value;
}

function notify<T>(observer: ((value: T) => void) | undefined, value: T) {
  try {
    if (observer) void Promise.resolve(observer(value)).catch(() => {});
  } catch {
    // The host's observer runs outside the customer event stream.
  }
}

const scopeOf = (b: EvidenceBatch) => JSON.stringify([b.userId, b.sourceId, b.trajectoryId]);

function sizeOf(b: EvidenceBatch) {
  return [
    b.content,
    b.sourceId,
    b.batchId,
    b.trajectoryId,
    b.userId,
    b.format,
    ...(b.gaps ?? []),
  ].reduce((size, field) => size + Buffer.byteLength(field), 0);
}

function freezeBatch(batch: EvidenceBatch, gap?: string): EvidenceBatch {
  const { sourceId, trajectoryId, userId, batchId, format, content } = batch;
  const copy: EvidenceBatch = { sourceId, trajectoryId, userId, batchId, format, content };
  if (batch.gaps || gap) {
    copy.gaps = [...(batch.gaps ?? [])];
    if (gap) copy.gaps.push(gap);
    Object.freeze(copy.gaps);
  }
  return Object.freeze(copy);
}

function failureKind(error: unknown) {
  const e = error as { code?: string; serverCode?: string; retryable?: boolean } | null;
  if (
    ["FORBIDDEN", "UNAUTHORIZED", "NOT_ENTITLED"].includes(e?.code ?? "") ||
    ["ORG_ACCESS_DENIED", "REVISION_REVOKED", "SUBJECT_ERASED", "SOURCE_REVOKED"].includes(
      e?.serverCode ?? "",
    )
  )
    return "access_denied";
  if (
    e?.retryable !== true ||
    (e.code === "CONFLICT" && e.serverCode !== "IDEMPOTENCY_IN_PROGRESS") ||
    ["INVALID_CONFIG", "INVALID_ARGUMENT", "IDEMPOTENCY_CONFLICT", "NOT_FOUND", "ABORTED"].includes(
      e.code ?? "",
    )
  )
    return "delivery_rejected";
  return "retry_exhausted";
}

export function createDelivery(options: DeliveryOptions) {
  const capacity = limit("maxPendingBatches", options.maxPendingBatches ?? 32, 1);
  const byteLimit = limit("maxPendingBytes", options.maxPendingBytes ?? 8 * 1024 * 1024, 1);
  const attempts = limit("maxAttempts", options.maxAttempts ?? 3, 1);
  const delay = limit("retryDelayMs", options.retryDelayMs ?? 250, 0);
  const lanes = new Map<string, Promise<void>>();
  const denied = new Set<string>();
  let allDenied = false;
  const overflow = new Map<string, number>();
  const failed = new Map<string, number>();
  const purges = new Map<string, Promise<void> | undefined>();
  const outbox = options.outbox;
  let draining: Promise<void> | undefined;
  let drainScheduled = false;
  let depth = 0;
  let bytes = 0;

  function report(code: DeliveryDiagnostic["code"], droppedBatches = 0) {
    notify(options.onError, { code, queueDepth: depth, droppedBatches });
  }

  function rememberLoss(map: Map<string, number>, key: string, count: number) {
    // Retain a bounded set of pending gap annotations. Every drop is also reported immediately.
    if (!map.has(key) && map.size >= capacity) {
      const oldest = map.keys().next();
      if (!oldest.done) map.delete(oldest.value);
    }
    map.set(key, Math.min(Number.MAX_SAFE_INTEGER, (map.get(key) ?? 0) + count));
  }

  function takeLoss(map: Map<string, number>, key: string) {
    const lost = map.get(key) ?? 0;
    map.delete(key);
    return lost;
  }

  function blocked(batch: EvidenceBatch, key: string) {
    if (purges.has(batch.userId)) return "purged";
    if (allDenied || denied.has(key)) return "access_denied";
    return undefined;
  }

  async function deliver(batch: EvidenceBatch) {
    const key = scopeOf(batch);
    for (let attempt = 1; ; attempt++) {
      const stopped = blocked(batch, key);
      if (stopped) return stopped;
      try {
        const receipt = await options.learning.evidence.submit(batch);
        notify(options.onReceipt, receipt);
        return "acknowledged";
      } catch (error) {
        const kind = failureKind(error);
        if (kind === "access_denied") {
          denied.add(key);
          // Keep denials for this capture's lifetime. Saturation fails closed.
          if (denied.size >= Math.max(1024, capacity)) allDenied = true;
        }
        if (kind !== "retry_exhausted" || attempt === attempts) return kind;
      }
      if (delay)
        await new Promise<void>((resolve) =>
          setTimeout(resolve, Math.min(10_000, delay * 2 ** (attempt - 1))),
        );
    }
  }

  async function persistOrDeliver(batch: EvidenceBatch, key: string) {
    if (!outbox) return deliver(batch);
    const stopped = blocked(batch, key);
    if (stopped) return stopped;
    try {
      await outbox.append(batch);
      return "persisted";
    } catch {
      return "outbox_failed";
    }
  }

  async function drainStored(batch: EvidenceBatch): Promise<OutboxDisposition> {
    const result = await deliver(freezeBatch(batch));
    if (result === "acknowledged") return "acknowledge";
    if (result === "retry_exhausted") {
      report(result);
      return "retry";
    }
    if (result === "delivery_rejected") rememberLoss(failed, scopeOf(batch), 1);
    report(result, 1);
    return "discard";
  }

  function scheduleDrain() {
    if (!outbox || drainScheduled) return draining;
    drainScheduled = true;
    const round: Promise<void> = (draining ?? Promise.resolve())
      .then(async () => {
        drainScheduled = false;
        await Promise.all(lanes.values());
        await outbox.drain(drainStored);
      })
      .catch(() => report("outbox_failed"))
      .finally(() => {
        if (draining === round) draining = undefined;
      });
    draining = round;
    return round;
  }

  function purge(userId: string) {
    const existing = purges.get(userId);
    if (existing) return existing;
    const subjectLanes = [...lanes].filter(([key]) => JSON.parse(key)[0] === userId);
    const work = Promise.all([...subjectLanes.map(([, pending]) => pending), draining]).then(
      async () => {
        try {
          await outbox?.purge(userId);
        } catch {
          purges.set(userId, undefined); // Keep the barrier until a successful host retry.
          report("outbox_failed");
          throw new LearningError("OUTBOX_PURGE_FAILED", { retryable: true });
        }
        for (const scoped of [overflow, failed, denied]) {
          for (const key of scoped.keys()) if (JSON.parse(key)[0] === userId) scoped.delete(key);
        }
        purges.delete(userId);
      },
    );
    purges.set(userId, work);
    return work;
  }

  return {
    enqueue(input: EvidenceBatch) {
      const key = scopeOf(input);
      const stopped = blocked(input, key);
      if (stopped) {
        report(stopped, 1);
        return;
      }
      let size = sizeOf(input);
      if (depth >= capacity || bytes + size > byteLimit) {
        rememberLoss(overflow, key, 1);
        report("queue_full", 1);
        return;
      }
      const batch = freezeBatch(input);
      const priorLoss = takeLoss(overflow, key);
      depth++;
      bytes += size;
      const previous = lanes.get(key) ?? Promise.resolve();
      const next = previous
        .then(async () => {
          let lost = priorLoss + takeLoss(failed, key);
          let prepared = batch;
          if (lost) {
            const gap = `Capture omitted ${lost} evidence ${lost === 1 ? "batch" : "batches"}.`;
            const extra = Buffer.byteLength(gap);
            if ((batch.gaps?.length ?? 0) < 64 && bytes + extra <= byteLimit) {
              prepared = freezeBatch(batch, gap);
              bytes += extra;
              size += extra;
            } else {
              rememberLoss(failed, key, lost);
              lost = 0;
            }
          }
          const result = await persistOrDeliver(prepared, key);
          if (result === "acknowledged" || result === "persisted") return;
          if (result !== "access_denied" && result !== "purged")
            rememberLoss(failed, key, lost + 1);
          report(result, 1);
        })
        .finally(() => {
          depth--;
          bytes -= size;
          if (lanes.get(key) === next) lanes.delete(key);
        });
      lanes.set(key, next);
      if (outbox) scheduleDrain();
    },
    purge,
    async flush() {
      if (outbox) await (draining ?? scheduleDrain());
      else await Promise.all(lanes.values());
    },
    report(code: CaptureDiagnosticCode) {
      report(code);
    },
  };
}
