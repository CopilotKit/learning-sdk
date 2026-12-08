import type { WireEvent } from "./event.js";

export interface CaptureBatch {
  batchId: string;
  events: readonly WireEvent[];
  /** Events lost since the last batch. The gateway records them as a gap. */
  dropped: number;
}

const encoder = new TextEncoder();
/** The gateway takes at most 50 events per push. */
const MAX_BATCH_EVENTS = 50;
// The gateway refuses a push over 64 KiB and an event over 16 KiB, measured on its own JSON
// re-encoding, which can run longer than JSON.stringify (1e-7 gains two bytes). Sizing against
// 3/4 of each limit keeps ordinary payloads clear of both.
const MAX_BATCH_BYTES = Math.floor((65_536 * 3) / 4);
export const MAX_EVENT_BYTES = Math.floor((16_384 * 3) / 4);
const MAX_DROPPED = 2_147_483_647;
const ENVELOPE_BYTES = encoder.encode(
  JSON.stringify({
    batchId: "00000000-0000-0000-0000-000000000000",
    events: [],
    dropped: MAX_DROPPED,
  }),
).length;

export const sizeOf = (event: WireEvent) => encoder.encode(JSON.stringify(event)).length;
export const addLoss = (prior: number, count: number) => Math.min(MAX_DROPPED, prior + count);

/**
 * Events waiting to be sent, oldest first, capped by count and bytes. Past either cap the oldest
 * event is dropped and counted, so a long outage keeps the newest activity.
 */
export class Outbox {
  private items: { event: WireEvent; bytes: number }[] = [];
  private bytes = 0;
  /** Events lost and not yet reported to the gateway. */
  dropped = 0;

  constructor(
    private readonly maxEvents = 100,
    private readonly maxBytes = 256 * 1024,
  ) {}

  get size() {
    return this.items.length;
  }

  /** Adds an event. Returns how many older events had to be dropped to make room. */
  add(event: WireEvent): number {
    const bytes = sizeOf(event);
    this.items.push({ event, bytes });
    this.bytes += bytes;
    let evicted = 0;
    while (this.items.length > this.maxEvents || this.bytes > this.maxBytes) {
      const oldest = this.items.shift();
      if (!oldest) break;
      this.bytes -= oldest.bytes;
      evicted++;
    }
    this.dropped = addLoss(this.dropped, evicted);
    return evicted;
  }

  /** Counts events that were lost elsewhere, for example a batch the gateway refused. */
  lose(count: number) {
    this.dropped = addLoss(this.dropped, count);
  }

  /** True when there is anything to send, events or a loss to report. */
  get pending() {
    return this.items.length > 0 || this.dropped > 0;
  }

  /** Takes the longest ordered prefix the gateway accepts in one push. */
  take(): CaptureBatch | undefined {
    if (!this.pending) return undefined;
    const events: WireEvent[] = [];
    let bytes = ENVELOPE_BYTES;
    for (const item of this.items) {
      const growth = item.bytes + (events.length ? 1 : 0);
      if (events.length === MAX_BATCH_EVENTS || bytes + growth > MAX_BATCH_BYTES) break;
      events.push(item.event);
      bytes += growth;
    }
    for (const item of this.items.splice(0, events.length)) this.bytes -= item.bytes;
    const batch = { batchId: crypto.randomUUID(), events, dropped: this.dropped };
    this.dropped = 0;
    return batch;
  }

  /** Every pending batch, for a page that is closing. Empties the outbox. */
  drain(): CaptureBatch[] {
    const batches: CaptureBatch[] = [];
    for (let batch = this.take(); batch; batch = this.take()) batches.push(batch);
    return batches;
  }
}

/**
 * The gateway deduplicates by `seq` within a Trajectory. A random start keeps two tabs of one
 * user apart even when they log in the same millisecond.
 */
export function firstSequence() {
  const random = new DataView(crypto.getRandomValues(new Uint8Array(8)).buffer);
  return (random.getUint32(0) & 0xfffff) * 2 ** 32 + random.getUint32(4);
}
