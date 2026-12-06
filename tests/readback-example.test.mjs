import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { buildReadbackBatch, publishReadback } from "../examples/producer-readback/javascript.mjs";

const write = {
  id: "invoice:submit:1",
  sequence: 7,
  recordedAt: "2026-12-06T10:00:00.250Z",
  priorRevision: "rev-1",
  result: { subject: "invoice-783", revision: "rev-2", receipt: "receipt-9" },
};
const read = {
  id: "invoice:read:1",
  sequence: 8,
  recordedAt: "2026-12-06T10:00:01Z",
  observedWriteId: write.id,
  result: { ...write.result },
};
const ids = {
  sourceId: "invoices",
  batchId: "proof-1",
  trajectoryId: "proof-trajectory-1",
  appUserId: "user-1",
};

function stubbedSeal(batch, eventCount) {
  const calls = [];
  const receipt = {
    sourceId: batch.sourceId,
    batchId: batch.batchId,
    trajectoryId: batch.trajectoryId,
    revisionId: "revision-1",
    eventCount,
    sha256: createHash("sha256").update(batch.content).digest("hex"),
  };
  const config = {
    appApiUrl: "https://app.example",
    organizationId: "org",
    projectId: "42",
    apiKey: "test-key",
    fetch: async (url, init) => {
      calls.push({ url, body: init.body });
      return Response.json(receipt, { status: 201 });
    },
  };
  return { calls, config, receipt };
}

test("the readback example freezes the original times, including a read at the write's instant", () => {
  const batch = buildReadbackBatch({ ...ids, write, read });
  const [sealedWrite, sealedRead] = JSON.parse(batch.content);
  assert.equal(sealedWrite.event.value.recordedAt, write.recordedAt);
  assert.equal(sealedRead.event.value.recordedAt, read.recordedAt);
  // The server compares milliseconds, so digits past them cannot reorder the pair.
  for (const recordedAt of ["2026-12-06T10:00:00.250Z", "2026-12-06T10:00:00.2509Z"])
    assert.doesNotThrow(() => buildReadbackBatch({ ...ids, write, read: { ...read, recordedAt } }));
});

test("the readback example refuses a time the server cannot resolve before anything is sealed", () => {
  for (const recordedAt of [
    undefined,
    1_765_015_200_000,
    "2026-12-06 10:00:00Z",
    "2026-12-06T10:00Z",
    "2026-12-06T11:00:00+01:00",
    "2026-12-06T10:00:00z",
    "2026-02-30T10:00:00Z",
    "2026-12-06T24:00:00Z",
  ]) {
    const label = String(recordedAt);
    assert.throws(
      () => buildReadbackBatch({ ...ids, write: { ...write, recordedAt }, read }),
      TypeError,
      label,
    );
    assert.throws(
      () => buildReadbackBatch({ ...ids, write, read: { ...read, recordedAt } }),
      TypeError,
      label,
    );
  }
  assert.throws(
    () =>
      buildReadbackBatch({
        ...ids,
        write,
        read: { ...read, recordedAt: "2026-12-06T10:00:00.249Z" },
      }),
    TypeError,
  );
});

test("the readback example returns the seal and its five-field reference", async () => {
  const batch = buildReadbackBatch({ ...ids, write, read });
  const seal = stubbedSeal(batch, 2);
  const { receipt, activityReference } = await publishReadback(seal.config, batch);
  assert.deepEqual(receipt, seal.receipt);
  assert.deepEqual(JSON.parse(Buffer.from(activityReference, "base64url").toString("utf8")), {
    sourceId: ids.sourceId,
    trajectoryId: ids.trajectoryId,
    revisionId: "revision-1",
    writeEventId: write.id,
    readEventId: read.id,
  });
});

test("a revision with other events reports that the batch is already sealed", async () => {
  const batch = buildReadbackBatch({ ...ids, write, read });
  const seal = stubbedSeal(batch, 3);
  await assert.rejects(publishReadback(seal.config, batch), (error) => {
    assert.match(error.message, /already sealed/iu);
    assert.match(error.message, /new batch ID/u);
    return true;
  });
  assert.equal(seal.calls.length, 1);
});
