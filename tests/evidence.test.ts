import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import { createEvidenceClient } from "../src/evidence/server";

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
  endUserId: "verified-user",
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
  const { submit } = createEvidenceClient({ ...config, fetch: fetcher });
  expect(await submit(batch)).toEqual(receipt);
  expect(await submit(batch)).toEqual(receipt);
  for (const [url, init] of fetcher.mock.calls) {
    expect(String(url)).toBe(
      "https://app.example/api/v2/organizations/my-org/projects/42/learning/evidence/sources/importer/batches",
    );
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-project-key");
    expect(init?.redirect).toBe("error");
    // The batch ID is the Idempotency-Key header (submitEvidenceBatch), never a body field.
    const { sourceId: _, batchId, ...body } = batch;
    expect(JSON.parse(String(init?.body))).toEqual(body);
    expect(new Headers(init?.headers).get("idempotency-key")).toBe(batchId);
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
  const { submit } = createEvidenceClient({ ...config, fetch: fetcher });
  await expect(submit(batch)).rejects.toMatchObject({ code: "INVALID_RECEIPT" });
  await expect(submit(batch)).rejects.toMatchObject({
    code: "IDEMPOTENCY_KEY_CONFLICT",
    status: 409,
    message: "IDEMPOTENCY_KEY_CONFLICT",
  });
});

it("refuses unusable content and batch IDs before a request, and keeps a source ID to one path segment", async () => {
  const fetcher = vi.fn<typeof fetch>();
  const { submit } = createEvidenceClient({ ...config, fetch: fetcher });
  for (const invalid of [
    { ...batch, content: "é".repeat(524289) },
    { ...batch, batchId: "not\nascii" },
    { ...batch, batchId: "x".repeat(129) },
    { ...batch, content: "" },
  ])
    await expect(submit(invalid)).rejects.toMatchObject({ code: "INVALID_REQUEST", status: 400 });
  expect(fetcher).not.toHaveBeenCalled();
  // A source ID is one path segment, whatever it contains.
  fetcher.mockResolvedValue(Response.json({ ...receipt, sourceId: "../private" }));
  await submit({ ...batch, sourceId: "../private" });
  expect(String(fetcher.mock.calls[0]?.[0])).toContain("/sources/..%2Fprivate/batches");
});

it("refuses unpaired surrogate text before claiming a digest of UTF-8 bytes", async () => {
  const fetcher = vi.fn<typeof fetch>();
  const { submit } = createEvidenceClient({ ...config, fetch: fetcher });
  await expect(submit({ ...batch, content: "\ud800" })).rejects.toMatchObject({
    code: "INVALID_REQUEST",
  });
  expect(fetcher).not.toHaveBeenCalled();
});

it("requires the organization and Project, and encodes both into the path", async () => {
  const organizationId = "é org/1";
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(receipt));
  const { submit } = createEvidenceClient({
    ...config,
    organizationId,
    projectId: "2147483647",
    fetch: fetcher,
  });
  expect(await submit(batch)).toEqual(receipt);
  expect(String(fetcher.mock.calls[0]?.[0])).toContain(
    `/organizations/${encodeURIComponent(organizationId)}/projects/2147483647/`,
  );
  for (const projectId of ["proj", "0", "01", ""])
    expect(() => createEvidenceClient({ ...config, projectId })).toThrow("INVALID_CONFIG");
  expect(() => createEvidenceClient({ ...config, organizationId: "" })).toThrow("INVALID_CONFIG");
  expect(() => createEvidenceClient({ ...config, appApiUrl: "http://app.example" })).toThrow(
    "INVALID_CONFIG",
  );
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
  const { submit } = createEvidenceClient({ ...config, fetch: fetcher });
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
  const { submit } = createEvidenceClient({
    ...config,
    appApiUrl: `http://127.0.0.1:${address.port}`,
    timeoutMs: fault === "deadline" ? 150 : undefined,
  });
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { seen, submit, close };
}

it.each([
  ["connection lost", "CONNECTION_FAILED", 503],
  ["temporary 503", "REQUEST_REFUSED", 503],
  ["deadline", "TIMEOUT", 504],
  ["cut-off success", "RECEIPT_UNCONFIRMED", 502],
  ["empty success", "RECEIPT_UNCONFIRMED", 502],
] as const)(
  "recovers the same receipt after %s over loopback HTTP",
  async (fault, code, status) => {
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
  const { submit } = createEvidenceClient({ ...config, fetch: fetcher });
  await expect(submit(batch)).rejects.toMatchObject({
    code: "REQUEST_REFUSED",
    status: 403,
    serverCode: "SOURCE_REVOKED",
    retryable: false,
  });
  await expect(submit(batch)).rejects.toMatchObject({
    code: "REQUEST_REFUSED",
    status: 429,
    serverCode: undefined,
    retryable: true,
  });
  await expect(submit(batch)).rejects.toMatchObject({
    code: "REQUEST_REFUSED",
    serverCode: "LEARNING_DELIVERY_UNAVAILABLE",
    retryable: false,
  });
  await expect(submit(batch)).rejects.toMatchObject({
    code: "REQUEST_REFUSED",
    serverCode: "VALIDATION_FAILED",
    retryable: false,
  });
  // A complete reply that is not a matching receipt stays final.
  await expect(submit(batch)).rejects.toMatchObject({ code: "INVALID_RECEIPT", retryable: false });
  await expect(submit(batch)).rejects.toMatchObject({ code: "INVALID_RECEIPT", retryable: false });
});

it("reports the caller's own cancellation as ABORTED, never as a connection failure", async () => {
  const fetcher = vi.fn<typeof fetch>();
  const { submit } = createEvidenceClient({ ...config, fetch: fetcher });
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
  const { submit } = createEvidenceClient({ ...config, fetch: fetcher });
  const pending = new AbortController();
  const result = submit(batch, pending.signal);
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  pending.abort();
  await expect(result).rejects.toMatchObject({ code: "ABORTED", status: 499, retryable: false });
});

it("sends the batch ID as the Idempotency-Key so a retry after a lost reply is recognized", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(receipt));
  const { submit } = createEvidenceClient({ ...config, fetch: fetcher });
  await submit(batch);
  expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get("idempotency-key")).toBe(
    batch.batchId,
  );
});

it("asks a token provider on every request, so a signed-in session can refresh its token", async () => {
  const tokens = ["a", "b"];
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(receipt));
  const { submit } = createEvidenceClient({
    ...config,
    apiKey: async () => tokens.shift() ?? "",
    fetch: fetcher,
  });
  await submit(batch);
  await submit(batch);
  const auth = fetcher.mock.calls.map(([, init]) =>
    new Headers(init?.headers).get("authorization"),
  );
  expect(auth).toEqual(["Bearer a", "Bearer b"]);
  // An empty or failing provider never reaches the network.
  await expect(submit(batch)).rejects.toMatchObject({ code: "CREDENTIAL_UNAVAILABLE" });
  expect(fetcher).toHaveBeenCalledTimes(2);
  const failing = createEvidenceClient({
    ...config,
    apiKey: () => {
      throw new Error("session expired");
    },
    fetch: fetcher,
  });
  await expect(failing.submit(batch)).rejects.toMatchObject({ code: "CREDENTIAL_UNAVAILABLE" });
  expect(() => createEvidenceClient({ ...config, apiKey: "bad key\n" })).toThrow("INVALID_CONFIG");
});

const where = (fetcher: ReturnType<typeof vi.fn<typeof fetch>>, call = 0) => {
  const [url, init] = fetcher.mock.calls[call] ?? [];
  return { url: new URL(String(url)), method: init?.method, init };
};
const evidence = "/api/v2/organizations/my-org/projects/42/learning/evidence";
const locator = { sourceId: "importer", trajectoryId: "session:1", revisionId: "revision-1" };
const summary = {
  batchId: "attempt:1",
  sourceId: "importer",
  trajectoryId: "session:1",
  revisionId: "revision-1",
  eventCount: 2,
  sha256: receipt.sha256,
  rangeStart: 0,
  cutoff: "2026-01-01T00:00:00.000Z",
  gaps: [],
  format: "ag-ui",
  converterVersion: "1",
};

it("lists revisions for a Trajectory and follows the cursor to the end", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ items: [], nextCursor: "c1" }))
    .mockResolvedValueOnce(Response.json({ items: [summary], nextCursor: null }));
  const client = createEvidenceClient({ ...config, fetch: fetcher });
  const first = await client.listRevisions({ trajectoryId: "session:1", limit: 1 });
  // An empty page is not the end.
  expect(first).toEqual({ items: [], nextCursor: "c1" });
  const second = await client.listRevisions({
    trajectoryId: "session:1",
    cursor: first.nextCursor ?? "",
  });
  expect(second.items).toEqual([summary]);
  const one = where(fetcher, 0);
  expect(one.method).toBe("GET");
  expect(one.url.pathname).toBe(`${evidence}/revisions`);
  expect(Object.fromEntries(one.url.searchParams)).toEqual({
    trajectoryId: "session:1",
    limit: "1",
  });
  expect(where(fetcher, 1).url.searchParams.get("cursor")).toBe("c1");
});

it("reads a manifest with its ranges, a page of events and one event by its native ID", async () => {
  const event = { id: "evt/1", event: { type: "CUSTOM", name: "checkout.finished" } };
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({
        ...summary,
        ranges: [{ ...summary, sequence: 1 }],
        nextCursor: "r2",
      }),
    )
    .mockResolvedValueOnce(Response.json({ items: [event], nextCursor: null }))
    .mockResolvedValueOnce(Response.json({ offset: 0, ...event }));
  const client = createEvidenceClient({ ...config, fetch: fetcher });
  const manifest = await client.readRevision(locator);
  // The wire names the page `ranges` with a top-level `nextCursor`. The SDK calls it `items`.
  expect(manifest).toEqual({
    ...summary,
    items: [{ ...summary, sequence: 1 }],
    nextCursor: "r2",
  });
  expect(manifest).not.toHaveProperty("ranges");
  expect(where(fetcher, 0).url.pathname).toBe(
    `${evidence}/sources/importer/trajectories/session%3A1/revisions/revision-1`,
  );
  expect(where(fetcher, 0).url.searchParams.has("include")).toBe(false);
  expect((await client.readEvents(locator, { limit: 100 })).items).toEqual([event]);
  expect(where(fetcher, 1).url.pathname).toMatch(/\/revisions\/revision-1\/events$/);
  expect(await client.readEvent(locator, "evt/1")).toMatchObject({ offset: 0, id: "evt/1" });
  expect(where(fetcher, 2).url.searchParams.get("eventId")).toBe("evt/1");
});

it("asks for the batch metadata of a revision with include=metadata", async () => {
  const metadata = { agent: { name: "agent", version: "1", extra: { title: "T" } } };
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({
      batchId: "b",
      sourceId: "importer",
      trajectoryId: "session:1",
      revisionId: "revision-1",
      eventCount: 1,
      sha256: "0".repeat(64),
      rangeStart: 0,
      cutoff: "2026-01-01T00:00:00Z",
      gaps: [],
      format: "atif",
      converterVersion: "1",
      ranges: [],
      nextCursor: null,
      metadata,
    }),
  );
  const client = createEvidenceClient({ ...config, fetch: fetcher });
  const manifest = await client.readRevision(
    { sourceId: "importer", trajectoryId: "session:1", revisionId: "revision-1" },
    { include: "metadata" },
  );
  expect(manifest.metadata).toEqual(metadata);
  expect(where(fetcher).url.searchParams.get("include")).toBe("metadata");
});

it("lists sources and reads one source's health", async () => {
  const health = {
    sourceId: "importer",
    access: "granted",
    lastSealedAt: null,
    lastStagedAt: null,
    pendingBatches: 0,
    knownGaps: 0,
    ownership: "project",
    contributorAccess: "granted",
    operatorAccess: "granted",
    canManage: true,
    actions: {
      withdrawConsent: true,
      grantConsent: false,
      disableOperator: true,
      enableOperator: false,
    },
  };
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ items: [health], nextCursor: null }))
    .mockResolvedValueOnce(Response.json(health));
  const client = createEvidenceClient({ ...config, fetch: fetcher });
  expect((await client.listSources()).items).toEqual([health]);
  expect(await client.readSourceHealth("importer")).toEqual(health);
  expect(where(fetcher, 1).url.pathname).toBe(`${evidence}/sources/importer/health`);
});

it("refuses a malformed read reply and a refused read with the server's code", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ items: "nope", nextCursor: null }))
    .mockResolvedValueOnce(Response.json({ code: "SOURCE_NOT_FOUND" }, { status: 404 }));
  const client = createEvidenceClient({ ...config, fetch: fetcher });
  await expect(client.listSources()).rejects.toMatchObject({
    code: "INVALID_RESPONSE",
    status: 502,
  });
  await expect(client.readSourceHealth("missing")).rejects.toMatchObject({
    code: "REQUEST_REFUSED",
    status: 404,
    serverCode: "SOURCE_NOT_FOUND",
    retryable: false,
  });
});

it("authorizes a source and records or withdraws the contributor's consent", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(async () => new Response(null, { status: 204 }));
  const client = createEvidenceClient({ ...config, fetch: fetcher });
  await client.setSourceAccess("importer", { access: "granted", authority: "operator" });
  await client.grantConsent("importer");
  await client.withdrawConsent("importer");
  const sent = [0, 1, 2].map((call) => {
    const { url, method, init } = where(fetcher, call);
    return [method, url.pathname, JSON.parse(String(init?.body))];
  });
  const path = `${evidence}/sources/importer`;
  expect(sent).toEqual([
    ["PUT", path, { access: "granted", authority: "operator" }],
    ["PUT", path, { access: "granted", authority: "contributor" }],
    ["PUT", path, { access: "revoked", authority: "contributor" }],
  ]);
  fetcher.mockResolvedValueOnce(Response.json({ code: "FORBIDDEN" }, { status: 403 }));
  await expect(client.grantConsent("importer")).rejects.toMatchObject({
    code: "REQUEST_REFUSED",
    status: 403,
  });
});

it("erases with a Project key and reports the 403 for a subject that other sources hold", async () => {
  // eraseEvidenceSubject accepts a Project key, but only for subjects held by that Project's key
  // sources. A subject that also appears in a Recording or in a person's source is a 403.
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(
      Response.json({ code: "ORG_ACCESS_DENIED", retryable: false }, { status: 403 }),
    );
  const client = createEvidenceClient({ ...config, apiKey: "project-key", fetch: fetcher });
  await client.eraseSubject("mine");
  // The code is what a local App API sends for this case.
  await expect(client.eraseSubject("shared")).rejects.toMatchObject({
    code: "REQUEST_REFUSED",
    status: 403,
    serverCode: "ORG_ACCESS_DENIED",
    retryable: false,
  });
  for (const [, init] of fetcher.mock.calls)
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer project-key");
});

it("erases an end user with the same credential that submitted their data", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(async () => new Response(null, { status: 204 }));
  const client = createEvidenceClient({ ...config, fetch: fetcher });
  await client.eraseSubject("user/with space@example.com");
  await client.eraseSubject("user", { idempotencyKey: "erase:7" });
  const { url, method, init } = where(fetcher);
  expect(method).toBe("DELETE");
  expect(url.pathname).toBe(
    `${evidence}/subjects/${encodeURIComponent("user/with space@example.com")}`,
  );
  expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-project-key");
  // eraseEvidenceSubject requires an Idempotency-Key: random by default, the caller's on a retry.
  expect(new Headers(init?.headers).get("idempotency-key")).toMatch(/^[0-9a-f-]{36}$/u);
  expect(new Headers(where(fetcher, 1).init?.headers).get("idempotency-key")).toBe("erase:7");
  await expect(client.eraseSubject("")).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  await expect(client.eraseSubject("u", { idempotencyKey: "bad key" })).rejects.toMatchObject({
    code: "INVALID_REQUEST",
  });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("maps erasure refusals: a Project key is refused today, a conflicting key is final", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json(
        { code: "FORBIDDEN", retryable: false, category: "permission" },
        { status: 403 },
      ),
    )
    .mockResolvedValueOnce(
      Response.json({ code: "IDEMPOTENCY_KEY_CONFLICT", retryable: false }, { status: 409 }),
    )
    .mockResolvedValueOnce(
      Response.json({ code: "IDEMPOTENCY_IN_PROGRESS", retryable: true }, { status: 409 }),
    );
  const client = createEvidenceClient({ ...config, fetch: fetcher });
  await expect(client.eraseSubject("u")).rejects.toMatchObject({
    code: "REQUEST_REFUSED",
    status: 403,
    serverCode: "FORBIDDEN",
    retryable: false,
  });
  await expect(client.eraseSubject("u")).rejects.toMatchObject({
    code: "IDEMPOTENCY_KEY_CONFLICT",
    retryable: false,
  });
  // The first request is still running: retry with the same key.
  await expect(client.eraseSubject("u")).rejects.toMatchObject({
    code: "REQUEST_REFUSED",
    serverCode: "IDEMPOTENCY_IN_PROGRESS",
    retryable: true,
  });
});
