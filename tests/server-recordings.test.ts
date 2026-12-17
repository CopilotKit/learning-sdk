import { createHash } from "node:crypto";
import { createLearningSdk } from "learning-sdk";
import { expect, it } from "vitest";
import { fakeIntelligence, ROOT } from "./support/fake-intelligence";

const member = { accessToken: "member", organizationId: "org_1", projectId: "42" };
const workflow = `${ROOT}/learning/workflows/review`;
const base = `${workflow}/recordings`;
const id = "lesson_1";
const bytes = "proof";
const sha256 = createHash("sha256").update(bytes).digest("hex");
const recording = {
  workflowId: "review",
  recordingId: id,
  interpretationId: crypto.randomUUID(),
  graphFragmentId: "lesson-1",
  createdBy: "pm",
  canWithdraw: true,
  createdAt: "2026-12-12T10:00:00Z",
  manifest: {
    recordingId: id,
    frames: [{ index: 3, sha256, bytes: bytes.length, contentType: "image/png" }],
    events: { sha256, bytes: bytes.length, contentType: "application/octet-stream" },
  },
  graph: { states: [], actions: [], uncertainties: ["No evidence of submission"] },
  transcript: null,
};

it("only returns recording bytes for a matching manifest part and rechecks access on every read", async () => {
  const part = (content: string, type: string) =>
    new Response(content, { headers: { "content-type": type, etag: `"${sha256}"` } });
  const frames = [
    part(bytes, "image/png"),
    part("other", "image/png"),
    part("longer", "image/png"),
    part(bytes, "audio/wav"),
    Response.json({ code: "LEARNING_RESOURCE_NOT_FOUND" }, { status: 404 }),
  ];
  const { fetch, calls } = fakeIntelligence({
    [`GET ${base}`]: () => Response.json({ items: [recording], nextCursor: null }),
    [`GET ${base}/${id}`]: () => Response.json(recording),
    [`GET ${base}/${id}/evidence/frames/3`]: () =>
      frames.shift() ?? new Response(null, { status: 500 }),
    [`GET ${base}/${id}/evidence/events`]: () => part(bytes, "application/octet-stream"),
    [`DELETE ${base}/${id}`]: () => new Response(null, { status: 204 }),
  });
  const { recordings } = createLearningSdk({ ...member, fetch });
  expect((await recordings.list("review")).items).toEqual([recording]);
  const at = await recordings.get("review", id);
  const read = () => recordings.downloadFrame(at, 3);
  expect(new TextDecoder().decode(await read())).toBe(bytes);
  expect(new TextDecoder().decode(await recordings.downloadEvents(at))).toBe(bytes);
  await expect(recordings.downloadNarration(at)).rejects.toMatchObject({
    code: "INVALID_ARGUMENT",
  });
  for (let n = 0; n < 3; n++)
    await expect(read()).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  await recordings.withdraw("review", id, { idempotencyKey: "withdraw-once" });
  expect(calls.at(-1)?.headers.get("idempotency-key")).toBe("withdraw-once");
  expect(calls.at(-1)?.body).toBeUndefined();
  await expect(read()).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("allows an account to retry generation at one version and read the job without repeated writes", async () => {
  const job = `${ROOT}/learning/model-operations`;
  const op = {
    operationId: crypto.randomUUID(),
    version: 1,
    kind: "revise",
    state: "queued",
    step: "queued",
    progress: { done: 0, total: 1 },
    result: null,
    error: null,
  };
  const done = { ...op, state: "succeeded", version: 2, result: { workflowId: "review" } };
  const { fetch, calls } = fakeIntelligence({
    [`POST ${workflow}/revisions`]: () => Response.json(op, { status: 202 }),
    [`GET ${job}/${op.operationId}`]: () => Response.json(done),
    [`GET ${job}`]: () => Response.json({ items: [done], nextCursor: null }),
  });
  const { operations } = createLearningSdk({ ...member, fetch });
  const receipt = await operations.retryGeneration("review", {
    idempotencyKey: "retry-1",
    expectedVersion: 1,
  });
  expect(calls[0]?.headers.get("if-match")).toBe('"1"');
  expect(calls[0]?.body).toEqual({ retryGeneration: true });
  expect((await operations.get(receipt.operationId)).state).toBe("succeeded");
  expect((await operations.list({ state: "succeeded", kind: "revise" })).items[0]).toEqual(done);
  expect(calls.at(-1)?.url.searchParams.get("kind")).toBe("revise");
  expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
});
