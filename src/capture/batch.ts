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
const maxQueuedEvents = maxWireEvents * 2;
const maxDropped = 2_147_483_647;
// The gateway refuses a batch over 64 KiB and an event over 16 KiB, measured on its own JSON
// re-encoding. That can run longer than JSON.stringify (a number such as 1e-7 gains two bytes).
// Sizing against 3/4 of each limit keeps ordinary payloads clear of both. A payload made almost
// entirely of such numbers can still land over a limit. The gateway then rejects the event, and
// the ACK reports it.
const safetyMargin = 4 / 3;
const maxWireBytes = Math.floor(65_536 / safetyMargin);
const maxEventBytes = Math.floor(16_384 / safetyMargin);
const envelopeBytes = encoder.encode(
  JSON.stringify({
    batchId: "00000000-0000-0000-0000-000000000000",
    events: [],
    dropped: maxDropped,
  }),
).length;

export const emptyQueue = (): Queue => ({ events: [], dropped: 0 });
export const addLoss = (prior: number, count: number) =>
  Number.isSafeInteger(count) && count >= 0 ? Math.min(maxDropped, prior + count) : prior;

// Gateway deduplicates by seq within a trajectory. Independent writers of a caller-owned
// ID need separate ranges even when they first emit during the same millisecond.
export function firstSequence() {
  const random = new DataView(crypto.getRandomValues(new Uint8Array(8)).buffer);
  return (random.getUint32(0) & 0xfffff) * 2 ** 32 + random.getUint32(4);
}

/**
 * Queue events as wire events. An object value keeps its fields and gains `seq`, which a
 * collector's own `seq` replaces. Any other value is wrapped as `{ data: value }`.
 */
export function enqueue(queue: Queue, batch: CollectorBatch, nextSeq: number) {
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
        value !== null && typeof value === "object" && !Array.isArray(value)
          ? value
          : { data: value };
      const wire = { type, name, timestamp, value: { ...fields, seq: nextSeq } };
      const size = encoder.encode(JSON.stringify(wire)).length;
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
