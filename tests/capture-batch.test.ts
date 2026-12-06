import { expect, it } from "vitest";
import { emptyQueue, enqueue, takeBatch } from "../src/capture/batch";

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
const event = (value: unknown) => ({
  type: "CUSTOM" as const,
  name: "metric",
  timestamp: 1_700_000_000_000,
  value,
});

it("keeps every batch under three quarters of the gateway's 64 KiB and 50-event limits", () => {
  // Each event is about 3 KiB. Two queue-fulls of them would exceed 64 KiB if packed together.
  const events = Array.from({ length: 100 }, () => event({ text: "x".repeat(3_000) }));
  let { queue } = enqueue(emptyQueue(), { events }, 1);
  expect(queue.events).toHaveLength(100);
  const sizes: number[] = [];
  while (queue.events.length > 0) {
    const taken = takeBatch(queue);
    expect(taken.batch.events.length).toBeGreaterThan(0);
    expect(taken.batch.events.length).toBeLessThanOrEqual(50);
    sizes.push(bytes(taken.batch));
    queue = taken.queue;
  }
  expect(sizes.length).toBeGreaterThan(2);
  for (const size of sizes) expect(size).toBeLessThanOrEqual(49_152);
});

it("drops and counts an event over three quarters of the 16 KiB event limit", () => {
  const { queue, accepted } = enqueue(
    emptyQueue(),
    { events: [event({ text: "x".repeat(13_000) }), event({ text: "small" })] },
    1,
  );
  expect(accepted).toBe(1);
  expect(queue.events).toHaveLength(1);
  expect(queue.dropped).toBe(1);
});

it("keeps an object's own fields, replaces a collector's seq, and wraps other values in data", () => {
  const { queue } = enqueue(
    emptyQueue(),
    { events: [event({ seq: "mine", x: 1 }), event("text"), event([1, 2])] },
    10,
  );
  expect(queue.events.map(({ wire }) => wire.value)).toEqual([
    { seq: 10, x: 1 },
    { data: "text", seq: 11 },
    { data: [1, 2], seq: 12 },
  ]);
});
