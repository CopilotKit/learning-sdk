import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createEvidenceSubmitter } from "../src/evidence/server";

const config = {
  appApiUrl: "https://app.example",
  organizationId: "my-org",
  projectId: "42",
  apiKey: "test-project-key",
};
const batch = {
  sourceId: "importer",
  batchId: "attempt:1",
  trajectoryId: "session:1",
  appUserId: "verified-user",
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

it("submits verified scope and stable bytes over authenticated HTTP, including a receipt replay", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(receipt, { status: 201 }))
    .mockResolvedValueOnce(Response.json(receipt));
  const submit = createEvidenceSubmitter({ ...config, fetch: fetcher });
  expect(await submit(batch)).toEqual(receipt);
  expect(await submit(batch)).toEqual(receipt);
  for (const [url, init] of fetcher.mock.calls) {
    expect(String(url)).toBe(
      "https://app.example/api/v2/organizations/my-org/projects/42/learning-evidence/sources/importer/batches",
    );
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-project-key");
    expect(init?.redirect).toBe("error");
    const { sourceId: _, ...body } = batch;
    expect(JSON.parse(String(init?.body))).toEqual(body);
  }
});

it("rejects mismatched receipts and conflicting replays without exposing response text", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ ...receipt, sha256: "0".repeat(64) }))
    .mockResolvedValueOnce(
      Response.json(
        { code: "IDEMPOTENCY_KEY_CONFLICT", detail: "private content" },
        { status: 409 },
      ),
    );
  const submit = createEvidenceSubmitter({ ...config, fetch: fetcher });
  await expect(submit(batch)).rejects.toMatchObject({ code: "INVALID_RECEIPT" });
  await expect(submit(batch)).rejects.toMatchObject({
    code: "IDEMPOTENCY_KEY_CONFLICT",
    status: 409,
    message: "IDEMPOTENCY_KEY_CONFLICT",
  });
});

it("refuses a path traversal and oversized UTF-8 content before a request", async () => {
  const fetcher = vi.fn<typeof fetch>();
  const submit = createEvidenceSubmitter({ ...config, fetch: fetcher });
  for (const invalid of [
    { ...batch, sourceId: "../private" },
    { ...batch, content: "é".repeat(524289) },
  ])
    await expect(submit(invalid)).rejects.toMatchObject({ code: "INVALID_BATCH" });
  expect(fetcher).not.toHaveBeenCalled();
});

it("refuses unpaired surrogate text before claiming a digest of UTF-8 bytes", async () => {
  const fetcher = vi.fn<typeof fetch>();
  const submit = createEvidenceSubmitter({ ...config, fetch: fetcher });
  await expect(submit({ ...batch, content: "\ud800" })).rejects.toMatchObject({
    code: "INVALID_BATCH",
  });
  expect(fetcher).not.toHaveBeenCalled();
});

it("uses the same scope and subject limits as Source Ingest", async () => {
  const organizationId = "é".repeat(200);
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(receipt));
  const submit = createEvidenceSubmitter({
    ...config,
    organizationId,
    projectId: "2147483647",
    fetch: fetcher,
  });
  expect(await submit(batch)).toEqual(receipt);
  expect(String(fetcher.mock.calls[0]?.[0])).toContain(
    `/organizations/${encodeURIComponent(organizationId)}/projects/2147483647/`,
  );
  for (const projectId of ["proj", "0", "01", "2147483648"])
    expect(() => createEvidenceSubmitter({ ...config, projectId })).toThrow(
      "INVALID_SUBMISSION_CONFIG",
    );
  await expect(submit({ ...batch, appUserId: "bad\u0085user" })).rejects.toMatchObject({
    code: "INVALID_BATCH",
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
});
