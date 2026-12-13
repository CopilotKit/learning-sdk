import { createHash } from "node:crypto";
import { createLearningSdk } from "learning-sdk";
import { expect, it } from "vitest";
import { fakeIntelligence, ROOT } from "./support/fake-intelligence";

const batch = {
  sourceId: "importer",
  batchId: "attempt:1",
  trajectoryId: "session:1",
  userId: "user_7",
  format: "ag-ui" as const,
  content: '[{"type":"CUSTOM","name":"checkout.finished"}]',
};
const receipt = {
  sourceId: batch.sourceId,
  batchId: batch.batchId,
  trajectoryId: batch.trajectoryId,
  revisionId: "revision-1",
  eventCount: 1,
  sha256: createHash("sha256").update(batch.content).digest("hex"),
};
const BATCHES = `POST ${ROOT}/learning/evidence/sources/importer/batches`;

it("submits a batch with the batch ID as Idempotency-Key and userId as endUserId on the wire", async () => {
  const { fetch, calls } = fakeIntelligence({
    [BATCHES]: () => Response.json(receipt, { status: 201 }),
  });
  const learning = createLearningSdk({ apiKey: "key", fetch });
  expect(await learning.evidence.submit(batch)).toEqual(receipt);
  const call = calls.at(-1);
  expect(call?.headers.get("idempotency-key")).toBe("attempt:1");
  expect(call?.body).toEqual({
    trajectoryId: "session:1",
    endUserId: "user_7",
    format: "ag-ui",
    content: batch.content,
  });
});

it("refuses a receipt that does not match, and a reused batch ID with other content", async () => {
  let reply = Response.json({ ...receipt, sha256: "0".repeat(64) });
  const { fetch } = fakeIntelligence({ [BATCHES]: () => reply });
  const learning = createLearningSdk({ apiKey: "key", fetch });
  await expect(learning.evidence.submit(batch)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  reply = Response.json({ code: "IDEMPOTENCY_KEY_CONFLICT", detail: "private" }, { status: 409 });
  await expect(learning.evidence.submit(batch)).rejects.toMatchObject({
    code: "IDEMPOTENCY_CONFLICT",
    retryable: false,
  });
});

it("checks a batch before any request", async () => {
  const { fetch, calls } = fakeIntelligence();
  const learning = createLearningSdk({ apiKey: "key", organizationId: "o", projectId: "1", fetch });
  for (const invalid of [
    { ...batch, content: "é".repeat(524_289) },
    { ...batch, batchId: "not\nascii" },
    { ...batch, batchId: "x".repeat(129) },
    { ...batch, content: "" },
    { ...batch, batchId: "a/b" },
    { ...batch, sourceId: "." },
    { ...batch, trajectoryId: "@session" },
    { ...batch, userId: "invalid\n" },
    { ...batch, gaps: [""] },
    { ...batch, gaps: Array(65).fill("missing") },
    { ...batch, content: "\ud800 lone surrogate" },
    { ...batch, userId: "" },
  ])
    await expect(learning.evidence.submit(invalid)).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  expect(calls).toHaveLength(0);
});

it("lists and reads revisions with a receipt as the reference", async () => {
  const revision = {
    ...receipt,
    rangeStart: 0,
    cutoff: "c",
    gaps: [],
    format: "ag-ui",
    converterVersion: "1",
  };
  const at = `${ROOT}/learning/evidence/sources/importer/trajectories/session%3A1/revisions/revision-1`;
  const { fetch, calls } = fakeIntelligence({
    [`GET ${ROOT}/learning/evidence/revisions`]: () =>
      Response.json({ items: [revision], nextCursor: null }),
    [`GET ${at}`]: ({ url }) =>
      Response.json({
        ...revision,
        ...(url.searchParams.get("include") === "metadata" ? { metadata: null } : {}),
        ranges: [{ ...revision, sequence: 1 }],
        nextCursor: null,
      }),
    [`GET ${at}/events`]: () =>
      Response.json({ items: [{ id: "e1", event: { type: "CUSTOM" } }], nextCursor: null }),
    [`GET ${at}/event`]: () => Response.json({ id: "e1", event: { type: "CUSTOM" }, offset: 0 }),
  });
  const learning = createLearningSdk({ apiKey: "key", fetch });
  const listed = await learning.evidence.listRevisions({ trajectoryId: "session:1" });
  expect(listed.items).toEqual([revision]);
  expect(calls.at(-1)?.url.searchParams.get("trajectoryId")).toBe("session:1");
  expect(await learning.evidence.getRevision(receipt)).toEqual(revision);
  expect(await learning.evidence.getRevision(receipt, { includeMetadata: true })).toEqual({
    ...revision,
    metadata: null,
  });
  expect((await learning.evidence.listRanges(receipt)).items).toEqual([
    { ...revision, sequence: 1 },
  ]);
  expect((await learning.evidence.listEvents(receipt)).items).toEqual([
    { id: "e1", event: { type: "CUSTOM" } },
  ]);
  expect(await learning.evidence.getEvent(receipt, "e1")).toEqual({
    offset: 0,
    id: "e1",
    event: { type: "CUSTOM" },
  });
  expect(calls.at(-1)?.url.searchParams.get("eventId")).toBe("e1");
});

it("lists and reads sources and sets access as contributor or operator", async () => {
  const source = { sourceId: "importer", access: "granted" };
  const { fetch, calls } = fakeIntelligence({
    [`GET ${ROOT}/learning/evidence/sources`]: () =>
      Response.json({ items: [source], nextCursor: null }),
    [`GET ${ROOT}/learning/evidence/sources/importer/health`]: () => Response.json(source),
    [`PUT ${ROOT}/learning/evidence/sources/importer`]: () => new Response(null, { status: 204 }),
  });
  const learning = createLearningSdk({ apiKey: "key", fetch });
  expect((await learning.sources.list()).items).toEqual([source]);
  expect(await learning.sources.get("importer")).toEqual(source);
  await learning.sources.setAccess("importer", { access: "revoked", authority: "contributor" });
  expect(calls.at(-1)?.body).toEqual({ access: "revoked", authority: "contributor" });
  await expect(
    // @ts-expect-error authority is required
    learning.sources.setAccess("importer", { access: "granted" }),
  ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
});

it("erases a user with an Idempotency-Key, and reports a refused Project key as FORBIDDEN", async () => {
  let status = 204;
  const { fetch, calls } = fakeIntelligence({
    [`DELETE ${ROOT}/learning/evidence/subjects/user%2F7`]: () =>
      status === 204
        ? new Response(null, { status })
        : Response.json({ code: "ORG_ACCESS_DENIED" }, { status }),
  });
  const learning = createLearningSdk({ apiKey: "key", fetch });
  await learning.users.erase("user/7", { idempotencyKey: "erase-1" });
  expect(calls.at(-1)?.headers.get("idempotency-key")).toBe("erase-1");
  await learning.users.erase("user/7");
  expect(calls.at(-1)?.headers.get("idempotency-key")).toMatch(/^[0-9a-f-]{36}$/u);
  status = 403;
  await expect(learning.users.erase("user/7")).rejects.toMatchObject({
    code: "FORBIDDEN",
    serverCode: "ORG_ACCESS_DENIED",
  });
  await expect(learning.users.erase("user/7", { idempotencyKey: "bad key" })).rejects.toMatchObject(
    {
      code: "INVALID_ARGUMENT",
    },
  );
});
