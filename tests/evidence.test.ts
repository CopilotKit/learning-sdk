import { createHash } from "node:crypto";
import { createServer } from "node:http";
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

it("accepts the sealed trajectory count past one file's 4096-event limit and replays each revision", async () => {
  const more = { ...batch, batchId: "attempt:2", content: '[{"id":"late","type":"CUSTOM"}]' };
  const full = {
    ...batch,
    content: JSON.stringify(
      Array.from({ length: 4096 }, (_, i) => ({ id: String(i), type: "CUSTOM" })),
    ),
  };
  const first = {
    ...receipt,
    revisionId: "first",
    eventCount: 4096,
    sha256: createHash("sha256").update(full.content).digest("hex"),
  };
  const second = {
    ...receipt,
    revisionId: "second",
    batchId: more.batchId,
    eventCount: 4097,
    sha256: createHash("sha256").update(more.content).digest("hex"),
  };
  const fetcher = vi.fn<typeof fetch>();
  for (const [reply, status] of [
    [first, 201],
    [second, 201],
    [first, 200],
    [second, 200],
  ] as const)
    fetcher.mockResolvedValueOnce(Response.json(reply, { status }));
  const submit = createEvidenceSubmitter({ ...config, fetch: fetcher });
  expect(await submit(full)).toEqual(first);
  expect(await submit(more)).toEqual(second);
  expect(await submit(full)).toEqual(first);
  expect(await submit(more)).toEqual(second);
});

type Fault = "connection lost" | "temporary 503" | "deadline" | "cut-off success" | "empty success";

/** A loopback Intelligence that applies one fault to the first request and then replays the receipt. */
async function loopback(fault: Fault | "stall") {
  const seen: string[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    seen.push(Buffer.concat(chunks).toString("utf8"));
    if (seen.length === 1 || fault === "stall") {
      if (fault === "connection lost") return request.socket.destroy();
      if (fault === "deadline" || fault === "stall") return;
      if (fault === "temporary 503") {
        response.writeHead(503, { "content-type": "application/problem+json" });
        return response.end(
          JSON.stringify({ code: "DEPENDENCY_UNAVAILABLE", retryable: true, detail: "private" }),
        );
      }
      if (fault === "empty success") {
        response.writeHead(201, { "content-type": "application/json", "content-length": 0 });
        return response.end();
      }
      response.writeHead(201, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(JSON.stringify(receipt)),
        connection: "close",
      });
      return response.end('{"sourceId":');
    }
    response.writeHead(200, { "content-type": "application/json" });
    return response.end(JSON.stringify(receipt));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing local port");
  const submit = createEvidenceSubmitter({
    ...config,
    appApiUrl: `http://127.0.0.1:${address.port}`,
  });
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { seen, submit, close };
}

it.each([
  ["connection lost", "CONNECTION_FAILED", 503],
  ["temporary 503", "SUBMISSION_REFUSED", 503],
  ["deadline", "CONNECTION_FAILED", 503],
  ["cut-off success", "RECEIPT_UNCONFIRMED", 502],
  ["empty success", "RECEIPT_UNCONFIRMED", 502],
] as const)(
  "recovers the same receipt after %s over loopback HTTP",
  async (fault, code, status) => {
    // Shorten only the first request's 15 s deadline, so the retry runs with the real one.
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    let deadlines = 0;
    const deadline =
      fault === "deadline"
        ? vi
            .spyOn(AbortSignal, "timeout")
            .mockImplementation((ms) => nativeTimeout(deadlines++ === 0 ? 150 : ms))
        : undefined;
    const server = await loopback(fault);
    try {
      await expect(server.submit(batch)).rejects.toMatchObject({
        code,
        status,
        retryable: true,
        message: code,
        serverCode: fault === "temporary 503" ? "DEPENDENCY_UNAVAILABLE" : undefined,
      });
      expect(server.seen).toHaveLength(1);
      await expect(server.submit(batch)).resolves.toEqual(receipt);
      expect(server.seen).toEqual([server.seen[0], server.seen[0]]);
    } finally {
      deadline?.mockRestore();
      await server.close();
    }
  },
);

it("adds bounded server metadata and preserves existing refusal codes", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({ error: { code: "SOURCE_REVOKED", retryable: false } }, { status: 403 }),
    )
    .mockResolvedValueOnce(Response.json({ code: "invalid secret value" }, { status: 429 }))
    .mockResolvedValueOnce(
      Response.json({ code: "LEARNING_DELIVERY_UNAVAILABLE", retryable: false }, { status: 503 }),
    )
    .mockResolvedValueOnce(Response.json({ code: "VALIDATION_FAILED" }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ ...receipt, eventCount: 0 }))
    .mockResolvedValueOnce(new Response("<html>ok</html>", { status: 200 }));
  const submit = createEvidenceSubmitter({ ...config, fetch: fetcher });
  await expect(submit(batch)).rejects.toMatchObject({
    code: "SUBMISSION_REFUSED",
    status: 403,
    serverCode: "SOURCE_REVOKED",
    retryable: false,
  });
  await expect(submit(batch)).rejects.toMatchObject({
    code: "SUBMISSION_REFUSED",
    status: 429,
    serverCode: undefined,
    retryable: true,
  });
  await expect(submit(batch)).rejects.toMatchObject({
    code: "SUBMISSION_REFUSED",
    serverCode: "LEARNING_DELIVERY_UNAVAILABLE",
    retryable: false,
  });
  await expect(submit(batch)).rejects.toMatchObject({
    code: "SUBMISSION_REFUSED",
    serverCode: "VALIDATION_FAILED",
    retryable: false,
  });
  // A complete reply that is not a matching receipt stays final.
  await expect(submit(batch)).rejects.toMatchObject({ code: "INVALID_RECEIPT", retryable: false });
  await expect(submit(batch)).rejects.toMatchObject({ code: "INVALID_RECEIPT", retryable: false });
});

it("reports the caller's own cancellation as ABORTED, never as a connection failure", async () => {
  const fetcher = vi.fn<typeof fetch>();
  const submit = createEvidenceSubmitter({ ...config, fetch: fetcher });
  const canceled = new AbortController();
  const reason = new Error("caller stopped");
  canceled.abort(reason);
  await expect(submit(batch, canceled.signal)).rejects.toMatchObject({
    code: "ABORTED",
    status: 499,
    retryable: false,
    message: "ABORTED",
    cause: reason,
  });
  expect(fetcher).not.toHaveBeenCalled();

  // After the request reaches a real server that has not replied yet.
  const server = await loopback("stall");
  try {
    const pending = new AbortController();
    const result = server.submit(batch, pending.signal);
    await vi.waitFor(() => expect(server.seen).toHaveLength(1));
    pending.abort();
    await expect(result).rejects.toMatchObject({ code: "ABORTED", status: 499, retryable: false });
  } finally {
    await server.close();
  }
});

it("reports cancellation while reading a successful reply as ABORTED", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(new ReadableStream<Uint8Array>(), { status: 201 }));
  const submit = createEvidenceSubmitter({ ...config, fetch: fetcher });
  const pending = new AbortController();
  const result = submit(batch, pending.signal);
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  pending.abort();
  await expect(result).rejects.toMatchObject({ code: "ABORTED", status: 499, retryable: false });
});
