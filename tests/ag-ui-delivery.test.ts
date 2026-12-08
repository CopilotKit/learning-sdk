import type { EvidenceBatch, EvidenceReceipt } from "@learning-sdk/server";
import { describe, expect, it, vi } from "vitest";
import { createDelivery } from "../packages/ag-ui/src/delivery.js";

function batch(id: number, trajectoryId = "thread-a", userId = "subject"): EvidenceBatch {
  return {
    sourceId: "chat",
    trajectoryId,
    userId,
    batchId: String(id),
    format: "ag-ui",
    content: JSON.stringify([{ id, event: { delta: "secret text" } }]),
  };
}

function receipt(item: EvidenceBatch): EvidenceReceipt {
  const { sourceId, trajectoryId, batchId } = item;
  return {
    sourceId,
    trajectoryId,
    batchId,
    revisionId: `rev-${batchId}`,
    eventCount: 1,
    sha256: "hash",
  };
}

function learning(submit: (item: EvidenceBatch) => Promise<EvidenceReceipt>) {
  return { evidence: { submit } };
}

function latch() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

describe("AG-UI evidence delivery", () => {
  it("submits off the caller's stack and orders each trajectory independently", async () => {
    const hold = latch();
    const seen: string[] = [];
    const onReceipt = vi.fn();
    const delivery = createDelivery({
      onReceipt,
      learning: learning(async (item) => {
        seen.push(item.batchId);
        if (item.batchId === "1") await hold.wait;
        return receipt(item);
      }),
    });
    delivery.enqueue(batch(1));
    delivery.enqueue(batch(2));
    delivery.enqueue(batch(3, "thread-b"));
    expect(seen).toEqual([]);
    await Promise.resolve();
    expect(seen).toEqual(["1", "3"]);
    const flushed = delivery.flush();
    hold.release();
    await flushed;
    expect(seen).toEqual(["1", "3", "2"]);
    expect(onReceipt.mock.calls.map(([r]) => r.revisionId)).toEqual(["rev-3", "rev-1", "rev-2"]);
  });

  it("drops excess batches and reports the gap only to the same trajectory", async () => {
    const seen: EvidenceBatch[] = [];
    const onError = vi.fn();
    const delivery = createDelivery({
      maxPendingBatches: 1,
      onError,
      learning: learning(async (b) => {
        seen.push(b);
        return receipt(b);
      }),
    });
    delivery.enqueue(batch(1));
    delivery.enqueue(batch(2));
    await delivery.flush();
    delivery.enqueue(batch(3, "other"));
    await delivery.flush();
    delivery.enqueue({ ...batch(4), gaps: ["previous gap"] });
    await delivery.flush();
    expect(seen.map((b) => b.batchId)).toEqual(["1", "3", "4"]);
    expect(seen[1]?.gaps).toBeUndefined();
    expect(seen[2]?.gaps).toEqual(["previous gap", "Capture omitted 1 evidence batch."]);
    expect(onError.mock.calls).toEqual([
      [{ code: "queue_full", queueDepth: 1, droppedBatches: 1 }],
    ]);
  });

  it("counts UTF-8 bytes and in-flight submissions against its local budget", async () => {
    const hold = latch();
    const onError = vi.fn();
    const submit = vi.fn(async (b: EvidenceBatch) => {
      await hold.wait;
      return receipt(b);
    });
    const delivery = createDelivery({ maxPendingBytes: 200, onError, learning: learning(submit) });
    delivery.enqueue({ ...batch(1), content: "火".repeat(40) });
    await Promise.resolve();
    delivery.enqueue({ ...batch(2), content: "火".repeat(40) });
    hold.release();
    await delivery.flush();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0].code).toBe("queue_full");
  });

  it("retries an uncertain commit with identical frozen bytes and metadata", async () => {
    const attempts: string[] = [];
    const original = { ...batch(1), gaps: ["gap"] };
    const expected = JSON.stringify(original);
    const onReceipt = vi.fn();
    const delivery = createDelivery({
      maxAttempts: 2,
      retryDelayMs: 0,
      onReceipt,
      learning: learning(async (b) => {
        attempts.push(JSON.stringify(b));
        if (attempts.length === 1) throw { retryable: true, code: "NETWORK_ERROR" };
        return receipt(b);
      }),
    });
    delivery.enqueue(original);
    original.content = "changed";
    original.gaps[0] = "changed";
    await delivery.flush();
    expect(attempts).toEqual([expected, expected]);
    expect(onReceipt).toHaveBeenCalledTimes(1);
  });

  it("bounds retry exhaustion, redacts errors, and marks the next queued batch", async () => {
    const seen: EvidenceBatch[] = [];
    const onError = vi.fn();
    const delivery = createDelivery({
      maxAttempts: 2,
      retryDelayMs: 0,
      onError,
      learning: learning(async (b) => {
        seen.push(b);
        if (b.batchId === "1") throw { retryable: true, message: "secret", code: "secret" };
        return receipt(b);
      }),
    });
    delivery.enqueue(batch(1));
    delivery.enqueue(batch(2));
    await delivery.flush();
    expect(seen.map((b) => b.batchId)).toEqual(["1", "1", "2"]);
    expect(seen[2]?.gaps).toEqual(["Capture omitted 1 evidence batch."]);
    expect(onError.mock.calls).toEqual([
      [{ code: "retry_exhausted", queueDepth: 2, droppedBatches: 1 }],
    ]);
  });

  it("replays an immutable batch when the previous submission is still committing", async () => {
    const submitted: EvidenceBatch[] = [];
    const onReceipt = vi.fn();
    const delivery = createDelivery({
      retryDelayMs: 0,
      onReceipt,
      learning: learning(async (b) => {
        submitted.push(b);
        if (submitted.length === 1)
          throw { code: "CONFLICT", serverCode: "IDEMPOTENCY_IN_PROGRESS", retryable: true };
        return receipt(b);
      }),
    });
    delivery.enqueue(batch(1));
    await delivery.flush();
    expect(submitted).toHaveLength(2);
    expect(submitted[0]).toBe(submitted[1]);
    expect(onReceipt).toHaveBeenCalledOnce();
  });

  it.each(["INVALID_ARGUMENT", "IDEMPOTENCY_CONFLICT"])(
    "stops retrying %s even if flagged retryable",
    async (code) => {
      const seen: string[] = [];
      const onError = vi.fn();
      const delivery = createDelivery({
        retryDelayMs: 0,
        onError,
        learning: learning(async (b) => {
          seen.push(b.batchId);
          if (b.batchId === "1") throw { retryable: true, code };
          return receipt(b);
        }),
      });
      delivery.enqueue(batch(1));
      delivery.enqueue(batch(2));
      await delivery.flush();
      expect(seen).toEqual(["1", "2"]);
      expect(onError.mock.calls[0]?.[0].code).toBe("delivery_rejected");
    },
  );

  it("blocks a denied trajectory across queued and future deliveries", async () => {
    const seen: string[] = [];
    const onError = vi.fn();
    const delivery = createDelivery({
      onError,
      learning: learning(async (b) => {
        seen.push(b.batchId);
        if (b.batchId === "1")
          throw { code: "FORBIDDEN", serverCode: "ORG_ACCESS_DENIED", retryable: true };
        return receipt(b);
      }),
    });
    delivery.enqueue(batch(1));
    delivery.enqueue(batch(2));
    await delivery.flush();
    delivery.enqueue(batch(3));
    delivery.enqueue(batch(4, "other", "other-user"));
    await delivery.flush();
    expect(seen).toEqual(["1", "4"]);
    expect(onError.mock.calls.map(([d]) => d.code)).toEqual([
      "access_denied",
      "access_denied",
      "access_denied",
    ]);
  });

  it("isolates failing async and sync observers from delivery", async () => {
    const onError = vi.fn(async () => {
      throw new Error("private failure");
    });
    const submit = vi.fn(async (item: EvidenceBatch) => receipt(item));
    const delivery = createDelivery({
      onError,
      onReceipt() {
        throw new Error("private failure");
      },
      learning: learning(submit),
    });
    delivery.report("scope_mismatch");
    delivery.enqueue(batch(1));
    await delivery.flush();
    expect(submit).toHaveBeenCalledOnce();
    expect(onError.mock.calls).toHaveLength(1);
  });

  it.each([
    { maxPendingBatches: 0 },
    { maxAttempts: Infinity },
    { retryDelayMs: -1 },
    { maxPendingBytes: NaN },
  ])("rejects invalid queue limits", (invalid) => {
    expect(() =>
      createDelivery({ ...invalid, learning: learning(async (b) => receipt(b)) }),
    ).toThrow();
  });
});

type Disposition = "acknowledge" | "discard" | "retry";

// The backing rows survive capture instances. Each drain leases a finite snapshot in FIFO order.
function memoryOutbox() {
  const rows: EvidenceBatch[] = [];
  return {
    rows,
    async append(b: EvidenceBatch) {
      rows.push(structuredClone(b));
    },
    async drain(send: (b: EvidenceBatch) => Promise<Disposition>) {
      const blocked = new Set<string>();
      for (const b of [...rows]) {
        if (blocked.has(b.trajectoryId)) continue;
        if ((await send(b)) === "retry") blocked.add(b.trajectoryId);
        else rows.splice(rows.indexOf(b), 1);
      }
    },
    async purge(userId: string) {
      for (const b of [...rows]) if (b.userId === userId) rows.splice(rows.indexOf(b), 1);
    },
  };
}

describe("AG-UI host outbox", () => {
  it("keeps an uncertain commit until a restarted process recovers the same receipt", async () => {
    const outbox = memoryOutbox();
    const sealed = new Map<string, EvidenceReceipt>();
    const seen: string[] = [];
    let lostResponse = true;
    const client = learning(async (b) => {
      seen.push(JSON.stringify(b));
      const accepted = sealed.get(b.batchId) ?? receipt(b);
      sealed.set(b.batchId, accepted);
      if (lostResponse) throw { code: "TIMEOUT", retryable: true };
      return accepted;
    });
    const onError = vi.fn();
    const first = createDelivery({ learning: client, outbox, maxAttempts: 1, onError });
    first.enqueue(batch(1));
    first.enqueue(batch(2));
    await first.flush();
    expect(outbox.rows.map((b) => b.batchId)).toEqual(["1", "2"]);
    expect(onError.mock.calls[0]?.[0]).toMatchObject({
      code: "retry_exhausted",
      droppedBatches: 0,
    });
    lostResponse = false;
    const onReceipt = vi.fn();
    const restarted = createDelivery({ learning: client, outbox, onReceipt });
    await restarted.flush();
    expect(outbox.rows).toEqual([]);
    expect(seen).toEqual([
      JSON.stringify(batch(1)),
      JSON.stringify(batch(1)),
      JSON.stringify(batch(2)),
    ]);
    expect([...sealed.keys()]).toEqual(["1", "2"]);
    expect(onReceipt.mock.calls.map(([r]) => r.revisionId)).toEqual(["rev-1", "rev-2"]);
  });

  it("accepts new ordered durable appends while an older upload is blocked", async () => {
    const outbox = memoryOutbox();
    const hold = latch();
    const started = latch();
    const delivery = createDelivery({
      outbox,
      learning: learning(async (b) => {
        if (b.batchId === "1") {
          started.release();
          await hold.wait;
        }
        return receipt(b);
      }),
    });
    delivery.enqueue(batch(1));
    await started.wait;
    delivery.enqueue(batch(2));
    await vi.waitFor(() => expect(outbox.rows.map((b) => b.batchId)).toEqual(["1", "2"]));
    hold.release();
    await delivery.flush();
    expect(outbox.rows).toEqual([]);
  });

  it("drops a failed append with a diagnostic and preserves its gap", async () => {
    const outbox = memoryOutbox();
    const originalAppend = outbox.append;
    outbox.append = async (b) => {
      if (b.batchId === "1") throw Error("secret");
      await originalAppend(b);
    };
    const onError = vi.fn();
    const seen: EvidenceBatch[] = [];
    const delivery = createDelivery({
      outbox,
      onError,
      learning: learning(async (b) => {
        seen.push(b);
        return receipt(b);
      }),
    });
    delivery.enqueue(batch(1));
    delivery.enqueue(batch(2));
    await delivery.flush();
    expect(onError.mock.calls[0]?.[0]).toMatchObject({ code: "outbox_failed", droppedBatches: 1 });
    expect(seen.map((b) => b.gaps)).toEqual([["Capture omitted 1 evidence batch."]]);
  });

  it("reports an unavailable drain without orphaning stored records", async () => {
    const outbox = memoryOutbox();
    const drain = outbox.drain;
    outbox.drain = async () => {
      throw Error("private failure");
    };
    const onError = vi.fn();
    const delivery = createDelivery({
      outbox,
      onError,
      learning: learning(async (b) => receipt(b)),
    });
    delivery.enqueue(batch(1));
    await delivery.flush();
    expect(outbox.rows).toHaveLength(1);
    expect(onError.mock.calls).toEqual([
      [{ code: "outbox_failed", queueDepth: 0, droppedBatches: 0 }],
    ]);
    outbox.drain = drain;
    await delivery.flush();
    expect(outbox.rows).toHaveLength(0);
  });

  it("discards a permanently rejected durable entry without blocking its successor", async () => {
    const outbox = memoryOutbox();
    await outbox.append(batch(1));
    await outbox.append(batch(2));
    const seen: string[] = [];
    const delivery = createDelivery({
      outbox,
      learning: learning(async (b) => {
        seen.push(b.batchId);
        if (b.batchId === "1") throw { code: "IDEMPOTENCY_CONFLICT" };
        return receipt(b);
      }),
    });
    await delivery.flush();
    expect(seen).toEqual(["1", "2"]);
    expect(outbox.rows).toEqual([]);
  });

  it("purges unacknowledged rows for only the erased subject after pending appends", async () => {
    const outbox = memoryOutbox();
    await outbox.append(batch(1));
    await outbox.append(batch(2, "other-thread", "other"));
    const seen: string[] = [];
    const delivery = createDelivery({
      outbox,
      maxAttempts: 1,
      learning: learning(async (b) => {
        seen.push(b.batchId);
        throw { code: "NETWORK_ERROR", retryable: true };
      }),
    });
    delivery.enqueue(batch(3));
    const purge = delivery.purge("subject");
    delivery.enqueue(batch(4));
    await purge;
    await delivery.flush();
    expect(seen.every((id) => id === "2")).toBe(true);
    expect(outbox.rows.map((b) => b.batchId)).toEqual(["2"]);
  });

  it("blocks queued writes and retries during a subject purge", async () => {
    const hold = latch();
    const seen: string[] = [];
    const delivery = createDelivery({
      retryDelayMs: 0,
      learning: learning(async (b) => {
        seen.push(b.batchId);
        if (b.batchId === "1") {
          await hold.wait;
          throw { retryable: true, code: "NETWORK_ERROR" };
        }
        return receipt(b);
      }),
    });
    delivery.enqueue(batch(1));
    delivery.enqueue(batch(2));
    await Promise.resolve();
    const purge = delivery.purge("subject");
    delivery.enqueue(batch(3));
    hold.release();
    await purge;
    await delivery.flush();
    expect(seen).toEqual(["1"]);
  });

  it("lets the host retry a failed purge and exposes no storage error content", async () => {
    const outbox = memoryOutbox();
    const purge = outbox.purge;
    outbox.purge = async () => {
      throw Error("secret storage details");
    };
    const onError = vi.fn();
    const delivery = createDelivery({
      outbox,
      onError,
      learning: learning(async (b) => receipt(b)),
    });
    await expect(delivery.purge("subject")).rejects.toMatchObject({
      name: "LearningError",
      code: "OUTBOX_PURGE_FAILED",
      message: "The evidence outbox purge failed.",
      retryable: true,
    });
    expect(onError.mock.calls).toEqual([
      [{ code: "outbox_failed", queueDepth: 0, droppedBatches: 0 }],
    ]);
    outbox.purge = purge;
    await delivery.purge("subject");
  });
});

describe("AG-UI delivery boundaries", () => {
  it("backs off exponentially between retryable submissions", async () => {
    vi.useFakeTimers();
    try {
      const start = Date.now();
      const attempted: number[] = [];
      const delivery = createDelivery({
        retryDelayMs: 20,
        maxAttempts: 3,
        learning: learning(async (b) => {
          attempted.push(Date.now() - start);
          if (attempted.length < 3) throw { retryable: true };
          return receipt(b);
        }),
      });
      delivery.enqueue(batch(1));
      const drained = delivery.flush();
      await vi.runAllTimersAsync();
      await drained;
      expect(attempted).toEqual([0, 20, 60]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains a gap until a batch has space in its gap list", async () => {
    const seen: EvidenceBatch[] = [];
    const delivery = createDelivery({
      maxPendingBatches: 1,
      learning: learning(async (b) => {
        seen.push(b);
        return receipt(b);
      }),
    });
    delivery.enqueue(batch(1));
    delivery.enqueue(batch(2));
    await delivery.flush();
    const gaps = Array.from({ length: 64 }, (_, i) => `gap-${i}`);
    delivery.enqueue({ ...batch(3), gaps });
    await delivery.flush();
    delivery.enqueue(batch(4));
    await delivery.flush();
    expect(seen[1]?.gaps).toEqual(gaps);
    expect(seen[2]?.gaps).toEqual(["Capture omitted 1 evidence batch."]);
  });

  it("preserves a failed purge barrier until the host successfully retries", async () => {
    const outbox = memoryOutbox();
    await outbox.append(batch(1));
    const purge = outbox.purge;
    outbox.purge = async () => {
      throw Error();
    };
    const submit = vi.fn(async (b: EvidenceBatch) => receipt(b));
    const delivery = createDelivery({ outbox, learning: learning(submit) });
    await expect(delivery.purge("subject")).rejects.toThrow();
    delivery.enqueue(batch(2));
    await delivery.flush();
    expect(submit).not.toHaveBeenCalled();
    outbox.purge = purge;
    await delivery.purge("subject");
  });

  it("completes an in-memory subject purge independently of another subject's pending network call", async () => {
    const hold = latch();
    const delivery = createDelivery({
      learning: learning(async (b) => {
        await hold.wait;
        return receipt(b);
      }),
    });
    delivery.enqueue(batch(1));
    let purged = false;
    const operation = delivery.purge("other").then(() => {
      purged = true;
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(purged).toBe(true);
    } finally {
      hold.release();
      await operation;
    }
  });
});

it("counts delivery gap text against the local byte budget", async () => {
  const seen: EvidenceBatch[] = [];
  const delivery = createDelivery({
    maxPendingBytes: 140,
    learning: learning(async (b) => {
      seen.push(b);
      return receipt(b);
    }),
  });
  delivery.enqueue({ ...batch(1), content: "x".repeat(1000) });
  delivery.enqueue({ ...batch(2), content: "x".repeat(110) });
  await delivery.flush();
  delivery.enqueue({ ...batch(3), content: "[]" });
  await delivery.flush();
  expect(seen.map((b) => b.gaps)).toEqual([undefined, ["Capture omitted 1 evidence batch."]]);
});

it("persists only evidence envelope fields in host storage", async () => {
  const outbox = memoryOutbox();
  const first = batch(1);
  const appended: string[] = [];
  outbox.append = async (b) => {
    appended.push(JSON.stringify(b));
  };
  const delivery = createDelivery({ outbox, learning: learning(async (b) => receipt(b)) });
  const wrapped = { ...first, headers: { authorization: "private" } };
  delivery.enqueue(wrapped);
  await delivery.flush();
  expect(appended).toEqual([JSON.stringify(first)]);
});

it("waits for a durable append already inside host storage before purging it", async () => {
  const outbox = memoryOutbox();
  const appended = latch();
  const release = latch();
  const append = outbox.append;
  outbox.append = async (b) => {
    appended.release();
    await release.wait;
    await append(b);
  };
  const submit = vi.fn(async (b: EvidenceBatch) => receipt(b));
  const delivery = createDelivery({ outbox, learning: learning(submit) });
  delivery.enqueue(batch(1));
  await appended.wait;
  const purge = delivery.purge("subject");
  expect(delivery.purge("subject")).toBe(purge);
  release.release();
  await purge;
  await delivery.flush();
  expect(submit).not.toHaveBeenCalled();
  expect(outbox.rows).toEqual([]);
});

it("waits for a claimed upload and prevents its queued successor during purge", async () => {
  const outbox = memoryOutbox();
  await outbox.append(batch(1));
  await outbox.append(batch(2));
  const claimed = latch();
  const release = latch();
  const seen: string[] = [];
  const delivery = createDelivery({
    outbox,
    learning: learning(async (b) => {
      seen.push(b.batchId);
      claimed.release();
      await release.wait;
      return receipt(b);
    }),
  });
  const flushed = delivery.flush();
  await claimed.wait;
  const purge = delivery.purge("subject");
  delivery.enqueue(batch(3));
  release.release();
  await Promise.all([flushed, purge]);
  expect(seen).toEqual(["1"]);
  expect(outbox.rows).toEqual([]);
});
