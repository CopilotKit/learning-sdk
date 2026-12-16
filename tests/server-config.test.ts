import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { codeFor, refusal } from "@learning-sdk/core/internal";
import { createLearningSdk, LearningError, learningErrorCodes } from "learning-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { fakeIntelligence, ROOT } from "./support/fake-intelligence";

afterEach(() => vi.restoreAllMocks());

const { version } = JSON.parse(
  readFileSync(new URL("../packages/core/package.json", import.meta.url), "utf8"),
);
/** The X-Learning-SDK format Intelligence accepts (app-api learning-client-headers.ts). */
const SDK_HEADER =
  /^(learning-sdk-js|learning-sdk-py)\/(\d{1,6}\.\d{1,6}\.\d{1,6}[0-9A-Za-z.+-]{0,40})$/;

const workflows = {
  items: [{ workflowId: "checkout", version: 1, acceptance: "accepted" }],
  nextCursor: null,
};

it("needs only an API key: managed URLs and a one-time Project lookup", async () => {
  const { fetch, calls } = fakeIntelligence({
    [`GET ${ROOT}/learning/workflows`]: () => Response.json(workflows),
  });
  const learning = createLearningSdk({ apiKey: "key_1", fetch });
  await learning.workflows.list();
  await learning.workflows.list();
  expect(calls.map((call) => `${call.url.origin}${call.url.pathname}`)).toEqual([
    "https://api.intelligence.copilotkit.ai/api/v2/runtime/project",
    `https://api.intelligence.copilotkit.ai${ROOT}/learning/workflows`,
    `https://api.intelligence.copilotkit.ai${ROOT}/learning/workflows`,
  ]);
  for (const call of calls) expect(call.headers.get("authorization")).toBe("Bearer key_1");
});

it("names the SDK and its package version in X-Learning-SDK on every request", async () => {
  const { fetch, calls } = fakeIntelligence({
    [`GET ${ROOT}/learning/workflows`]: () => Response.json(workflows),
  });
  await createLearningSdk({ apiKey: "key_1", fetch }).workflows.list();
  expect(calls).toHaveLength(2);
  for (const call of calls) {
    const header = call.headers.get("x-learning-sdk");
    expect(header).toBe(`learning-sdk-js/${version}`);
    expect(header).toMatch(SDK_HEADER);
    expect(header?.length).toBeLessThanOrEqual(128);
  }
});

it("skips the lookup when the IDs are passed, and retries a lookup that failed", async () => {
  const explicit = fakeIntelligence({
    "GET /api/v2/organizations/o/projects/7/learning/workflows": () => Response.json(workflows),
  });
  await createLearningSdk({
    apiKey: "key",
    organizationId: "o",
    projectId: "7",
    fetch: explicit.fetch,
  }).workflows.list();
  expect(explicit.calls).toHaveLength(1);

  let fail = true;
  const flaky = fakeIntelligence({
    "GET /api/v2/runtime/project": () =>
      fail
        ? Response.json({ code: "UNAVAILABLE" }, { status: 503 })
        : Response.json({ organizationId: "org_1", projectId: "42" }),
    [`GET ${ROOT}/learning/workflows`]: () => Response.json(workflows),
  });
  const learning = createLearningSdk({ apiKey: "key", fetch: flaky.fetch });
  await expect(learning.workflows.list()).rejects.toMatchObject({
    code: "SERVER_ERROR",
    retryable: true,
  });
  fail = false;
  await expect(learning.workflows.list()).resolves.toMatchObject({
    items: [{ workflowId: "checkout" }],
  });
});

it("takes an access token function, which needs the IDs and runs before every request", async () => {
  const { fetch, calls } = fakeIntelligence({
    [`GET ${ROOT}/learning/workflows`]: () => Response.json(workflows),
  });
  let n = 0;
  const learning = createLearningSdk({
    accessToken: async () => `token_${++n}`,
    organizationId: "org_1",
    projectId: "42",
    fetch,
  });
  await learning.workflows.list();
  await learning.workflows.list();
  expect(calls.map((call) => call.headers.get("authorization"))).toEqual([
    "Bearer token_1",
    "Bearer token_2",
  ]);
  expect(() =>
    // @ts-expect-error an access token needs the organization and Project
    createLearningSdk({ accessToken: "t", fetch }),
  ).toThrow(expect.objectContaining({ code: "INVALID_CONFIG" }));
  const failing = createLearningSdk({
    accessToken: async () => {
      throw new Error("signed out");
    },
    organizationId: "o",
    projectId: "1",
    fetch,
  });
  await expect(failing.workflows.list()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
});

it("refuses unsafe options before any request", () => {
  const bad: unknown[] = [
    {},
    { apiKey: "a", accessToken: "b", organizationId: "o", projectId: "1" },
    { apiKey: "has space" },
    { apiKey: "k", apiUrl: "http://example.com", wsUrl: "wss://example.com" },
    { apiKey: "k", apiUrl: "https://user:pw@example.com", wsUrl: "wss://example.com" },
    { apiKey: "k", apiUrl: "https://example.com", wsUrl: "https://example.com" },
    { apiKey: "k", organizationId: "o" },
    { apiKey: "k", timeoutMs: 0 },
  ];
  vi.spyOn(console, "warn").mockImplementation(() => {});
  for (const options of bad)
    expect(() => createLearningSdk(options as never)).toThrow(
      expect.objectContaining({ code: "INVALID_CONFIG" }),
    );
});

it("warns when only one of apiUrl and wsUrl is overridden", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  createLearningSdk({ apiKey: "k", apiUrl: "https://api.example" });
  expect(warn).toHaveBeenCalledOnce();
  createLearningSdk({ apiKey: "k", apiUrl: "https://api.example", wsUrl: "wss://ws.example" });
  createLearningSdk({ apiKey: "k", apiUrl: "http://localhost:4000", wsUrl: "ws://localhost:4001" });
  expect(warn).toHaveBeenCalledOnce();
});

it.each([
  [400, "VALIDATION_ERROR", "INVALID_ARGUMENT", false],
  [401, "AUTH_UNAUTHENTICATED", "UNAUTHORIZED", false],
  [403, "ORG_ACCESS_DENIED", "FORBIDDEN", false],
  [403, "TRAJECTORIES_NOT_ENABLED", "NOT_ENTITLED", false],
  [404, "WORKFLOW_NOT_FOUND", "NOT_FOUND", false],
  [409, "IDEMPOTENCY_KEY_CONFLICT", "IDEMPOTENCY_CONFLICT", false],
  [409, "IDEMPOTENCY_IN_PROGRESS", "CONFLICT", false],
  [409, "TRAJECTORY_NOT_SEALED", "TRAJECTORY_NOT_SEALED", true],
  [413, "TRAJECTORY_ATIF_TOO_LARGE", "TRAJECTORY_TOO_LARGE", false],
  [429, undefined, "RATE_LIMITED", true],
  [500, undefined, "SERVER_ERROR", true],
  [503, "MARKETPLACE_LICENSE_REQUIRED", "NOT_ENTITLED", false],
])("maps %i %s to %s", (status, serverCode, code, retryable) => {
  const error = refusal({
    status,
    ok: false,
    data: serverCode === undefined ? undefined : { code: serverCode, detail: "secret text" },
    requestId: "req_1",
  });
  expect(error).toMatchObject({ code, retryable, status, serverCode, requestId: "req_1" });
  expect(error.message).not.toContain("secret");
  expect(codeFor(status, serverCode)).toBe(code);
});

it("takes the server's retry flag, including from a nested error object", () => {
  expect(
    refusal({
      status: 409,
      ok: false,
      data: { error: { code: "IDEMPOTENCY_IN_PROGRESS", retryable: true } },
      requestId: undefined,
    }),
  ).toMatchObject({ code: "CONFLICT", retryable: true, serverCode: "IDEMPOTENCY_IN_PROGRESS" });
  // A lowercase or free-text code is never kept.
  expect(
    refusal({ status: 400, ok: false, data: { code: "has spaces in it" }, requestId: undefined })
      .serverCode,
  ).toBeUndefined();
});

it("documents every code once, and the Python list matches", () => {
  const doc = readFileSync(new URL("../docs/ERROR-CODES.md", import.meta.url), "utf8");
  const documented = [...doc.matchAll(/^\| `([A-Z_]+)` \|/gm)].map((match) => match[1]);
  expect([...documented].sort()).toEqual([...learningErrorCodes].sort());
  expect(new Set(documented).size).toBe(documented.length);
  const python = readFileSync(
    new URL("../python/src/learning_sdk/_errors.py", import.meta.url),
    "utf8",
  );
  const codes = [...python.matchAll(/^ {4}"([A-Z_]+)",$/gm)].map((match) => match[1]);
  const marked = [...doc.matchAll(/^\| `([A-Z_]+)` \|.*\| yes \|$/gm)].map((match) => match[1]);
  expect([...codes].sort()).toEqual([...new Set(marked)].sort());
});

it("writes readable messages without bodies or secrets", () => {
  expect(new LearningError("NOT_FOUND", { status: 404 }).message).toBe("Not found (404).");
  expect(new LearningError("INVALID_ARGUMENT", { detail: "userId is required." }).message).toBe(
    "userId is required.",
  );
});

it("reports a dropped connection, a timeout and a cut-off success over real HTTP", async () => {
  const server = createServer((request, response) => {
    if (request.url?.endsWith("/drop")) request.socket.destroy();
    else if (request.url?.endsWith("/slow")) setTimeout(() => response.end("{}"), 500);
    else if (request.url?.endsWith("/cut")) {
      response.writeHead(200, { "content-type": "application/json", "content-length": "100" });
      response.write('{"items":[');
      setTimeout(() => request.socket.destroy(), 20);
    } else {
      response.writeHead(200, { "content-type": "application/json", "x-request-id": "req_9" });
      response.end(JSON.stringify({ organizationId: "o", projectId: "1" }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  try {
    const learning = createLearningSdk({
      apiKey: "k",
      apiUrl: `http://127.0.0.1:${port}`,
      wsUrl: `ws://127.0.0.1:${port}`,
      timeoutMs: 200,
    });
    const at = (name: string) => learning.workflows.get(name);
    await expect(at("drop")).rejects.toMatchObject({ code: "NETWORK_ERROR", retryable: true });
    await expect(at("slow")).rejects.toMatchObject({ code: "TIMEOUT", retryable: true });
    await expect(at("cut")).rejects.toMatchObject({ code: "INVALID_RESPONSE", retryable: true });
    const aborted = new AbortController();
    aborted.abort();
    await expect(learning.workflows.get("x", { signal: aborted.signal })).rejects.toMatchObject({
      code: "ABORTED",
    });
  } finally {
    server.close();
  }
});
