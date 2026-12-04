import { expect, it } from "vitest";
import { emptyQueue, enqueue, takeBatch } from "../src/capture/batch";

// Model of the gateway's Jason re-encoding of JSON numbers. Erlang writes a one-digit
// mantissa as "1.0e-7" where JavaScript writes "1e-7", and drops the exponent's "+".
const asGatewayEncodes = (json: string) =>
  json.replace(/(?<![\w.])(-?\d)e\+?(-?\d+)/g, "$1.0e$2").replace(/(\d\.\d+)e\+/g, "$1e");

it("sizes a batch by the gateway's re-encoding, not JavaScript's shorter float form", () => {
  const value = { samples: Array.from({ length: 1_000 }, () => 1e-7) };
  const events = Array.from({ length: 20 }, () => ({
    type: "CUSTOM" as const,
    name: "metric",
    timestamp: 1_700_000_000_000,
    value,
  }));
  const { queue } = enqueue(emptyQueue(), { events }, 1, false);
  expect(queue.events).toHaveLength(20);
  const { batch } = takeBatch(queue);
  expect(batch.events.length).toBeGreaterThan(0);
  const gatewayBytes = new TextEncoder().encode(asGatewayEncodes(JSON.stringify(batch))).length;
  expect(gatewayBytes).toBeLessThanOrEqual(65_536);
});

it("drops an event whose gateway encoding exceeds the per-event limit", () => {
  // 2,800 one-digit exponent floats: about 14 KB in JavaScript, about 19.6 KB at the gateway.
  const value = { samples: Array.from({ length: 2_800 }, () => 1e-7) };
  const { queue } = enqueue(
    emptyQueue(),
    { events: [{ type: "CUSTOM", name: "metric", timestamp: 1_700_000_000_000, value }] },
    1,
    false,
  );
  expect(queue.events).toHaveLength(0);
  expect(queue.dropped).toBe(1);
});
