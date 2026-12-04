import { parseTrajectoryEvent } from "./event.js";
import type { CaptureBatch } from "./transport.js";

export interface CollectorBatch {
  /** When the collector declares a source trajectory, it must match the bound sink. */
  trajectoryId?: string;
  events: readonly ReturnType<typeof parseTrajectoryEvent>[];
  dropped?: number;
}

type WireEvent = CaptureBatch["events"][number];
export interface Queue {
  events: { wire: WireEvent; bytes: number }[];
  dropped: number;
}

const encoder = new TextEncoder();
const maxWireEvents = 50;
const maxWireBytes = 65_536;
const maxEventBytes = 16_384;
// Allow two complete collector flushes while waiting for an ACK. Individual event limits
// bound this backlog to 1.5625 MiB of serialized evidence, plus one in-flight wire batch.
const maxQueuedEvents = maxWireEvents * 2;
const maxDropped = 2_147_483_647;
const envelopeBytes = encoder.encode(
  JSON.stringify({
    batchId: "00000000-0000-0000-0000-000000000000",
    events: [],
    dropped: maxDropped,
  }),
).length;

// The gateway measures both limits on its own Jason re-encoding of the payload. Erlang
// writes a float with a one-digit mantissa and an exponent as "1.0e-7", where JavaScript
// writes "1e-7": two bytes more. Every other number is the same length or shorter there,
// and Jason escapes strings as JSON.stringify does. Count two bytes per such number.
function gatewayGrowth(value: unknown): number {
  if (typeof value === "number") return /^\de/.test(String(Math.abs(value))) ? 2 : 0;
  if (value === null || typeof value !== "object") return 0;
  let growth = 0;
  for (const item of Array.isArray(value) ? value : Object.values(value))
    growth += gatewayGrowth(item);
  return growth;
}

export const emptyQueue = (): Queue => ({ events: [], dropped: 0 });
export const addLoss = (prior: number, count: number) =>
  Number.isSafeInteger(count) && count >= 0 ? Math.min(maxDropped, prior + count) : prior;

// Gateway deduplicates by seq within a trajectory. Independent writers of a caller-owned
// ID need separate ranges even when they first emit during the same millisecond.
export function firstSequence() {
  const random = new DataView(crypto.getRandomValues(new Uint8Array(8)).buffer);
  return (random.getUint32(0) & 0xfffff) * 2 ** 32 + random.getUint32(4);
}

export function enqueue(queue: Queue, batch: CollectorBatch, nextSeq: number, collector: boolean) {
  const events = [...queue.events];
  let dropped = addLoss(queue.dropped, batch.dropped ?? 0);
  let accepted = 0;
  for (const source of batch.events) {
    if (events.length >= maxQueuedEvents || !Number.isSafeInteger(nextSeq)) {
      dropped = addLoss(dropped, 1);
      continue;
    }
    try {
      // Snapshot now. Application mutation or toJSON must never change a retried batch.
      const { type, name, timestamp, value } = parseTrajectoryEvent(source);
      const fields =
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        (collector || !Object.hasOwn(value, "seq"))
          ? value
          : { data: value };
      const wire = {
        type,
        name,
        timestamp,
        value: { ...fields, seq: nextSeq },
      };
      const size = encoder.encode(JSON.stringify(wire)).length + gatewayGrowth(wire);
      if (size > maxEventBytes) {
        dropped = addLoss(dropped, 1);
        continue;
      }
      nextSeq++;
      events.push({ wire, bytes: size });
      accepted++;
    } catch {
      dropped = addLoss(dropped, 1);
    }
  }
  return { queue: { events, dropped }, nextSeq, accepted };
}

/** Take the longest ordered prefix permitted by Phoenix. A retry keeps this exact batch. */
export function takeBatch(queue: Queue): { batch: CaptureBatch; queue: Queue } {
  const events: WireEvent[] = [];
  let bytes = envelopeBytes;
  for (const item of queue.events) {
    const growth = item.bytes + (events.length ? 1 : 0);
    if (events.length === maxWireEvents || bytes + growth > maxWireBytes) break;
    events.push(item.wire);
    bytes += growth;
  }
  return {
    batch: { batchId: crypto.randomUUID(), events, dropped: queue.dropped },
    queue: { events: queue.events.slice(events.length), dropped: 0 },
  };
}
