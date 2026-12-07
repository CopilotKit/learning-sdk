import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import { createLearningClient, paginate } from "../src/learning/server";

const config = {
  appApiUrl: "https://app.example",
  organizationId: "my-org",
  projectId: "42",
  apiKey: "test-token",
};
const project = "/api/v2/organizations/my-org/projects/42";
const learning = `${project}/learning`;
const where = (fetcher: ReturnType<typeof vi.fn<typeof fetch>>, call = 0) => {
  const [url, init] = fetcher.mock.calls[call] ?? [];
  return { url: new URL(String(url)), method: init?.method, init };
};
const locator = { sourceId: "importer", trajectoryId: "session:1", revisionId: "revision-1" };
const workflow = {
  workflowId: "checkout",
  version: 3,
  acceptance: "accepted",
  mergedInto: null,
  origin: "discovered",
  name: "Checkout",
  description: "Buy the cart",
  outcome: "Order placed",
  conditions: ["cart not empty"],
  humanDecisions: [],
  source: locator,
};

it("lists Workflows with cursor and limit and reads one, unwrapped from any envelope", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ items: [workflow], nextCursor: "w2" }))
    .mockResolvedValueOnce(Response.json(workflow))
    .mockResolvedValueOnce(
      Response.json({ acceptance: "merged", mergedInto: "checkout", version: 4 }),
    );
  const client = createLearningClient({ ...config, fetch: fetcher });
  expect(await client.listWorkflows({ cursor: "w1", limit: 1 })).toEqual({
    items: [workflow],
    nextCursor: "w2",
  });
  expect(await client.readWorkflow("checkout")).toEqual(workflow);
  expect(await client.readWorkflowAcceptance("a/b")).toEqual({
    acceptance: "merged",
    mergedInto: "checkout",
    version: 4,
  });
  const first = where(fetcher, 0);
  expect(first.method).toBe("GET");
  expect(first.url.pathname).toBe(`${learning}/workflows`);
  expect(Object.fromEntries(first.url.searchParams)).toEqual({ cursor: "w1", limit: "1" });
  expect(new Headers(first.init?.headers).get("authorization")).toBe("Bearer test-token");
  expect(where(fetcher, 1).url.pathname).toBe(`${learning}/workflows/checkout`);
  expect(where(fetcher, 2).url.pathname).toBe(`${learning}/workflows/a%2Fb/acceptance`);
});

it("reads occurrences, evidence citations and Insights as pages", async () => {
  const occurrence = {
    ...locator,
    workflowId: "checkout",
    matchedWorkflowId: "checkout",
    assessmentId: "as-1",
    occurrenceId: "oc-1",
    graphRevision: 2,
    sourceEventIds: ["e1"],
    observedAt: "2026-01-01T00:00:00Z",
    completion: "completed",
    correction: "unknown",
    included: true,
    reviewVersion: 1,
  };
  const citation = {
    ...locator,
    kind: "representative",
    eventId: "e1",
    matchedWorkflowId: "checkout",
  };
  const insight = {
    ...locator,
    insightId: "in-1",
    kind: "procedure",
    finding: "Users retry the payment step",
    sourceEventIds: ["e1"],
    assessorVersion: "1",
    graphRevision: 2,
  };
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ items: [occurrence], nextCursor: null }))
    .mockResolvedValueOnce(
      Response.json({ source: locator, citations: [citation], nextCursor: "c2" }),
    )
    .mockResolvedValueOnce(Response.json({ items: [insight], nextCursor: null }));
  const client = createLearningClient({ ...config, fetch: fetcher });
  expect((await client.listOccurrences("checkout")).items).toEqual([occurrence]);
  // The wire names the page `citations`. The SDK calls it `items`, like every list.
  expect(await client.readWorkflowEvidence("checkout", { limit: 5 })).toEqual({
    source: locator,
    items: [citation],
    nextCursor: "c2",
  });
  expect(await client.listInsights("checkout")).toEqual({ items: [insight], nextCursor: null });
  expect(where(fetcher, 0).url.pathname).toBe(`${learning}/workflows/checkout/occurrences`);
  expect(where(fetcher, 1).url.pathname).toBe(`${learning}/workflows/checkout/evidence`);
  expect(where(fetcher, 2).url.pathname).toBe(`${learning}/workflows/checkout/insights`);
});

it("reads metrics for a time window as start and end, and keeps a null rate", async () => {
  const empty = {
    total: 0,
    completionKnown: 0,
    completed: 0,
    completionUnknown: 0,
    correctionKnown: 0,
    corrected: 0,
    correctionUnknown: 0,
    completionRate: null,
    correctionRate: null,
  };
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(empty));
  const client = createLearningClient({ ...config, fetch: fetcher });
  expect(
    await client.readMetrics("checkout", {
      start: new Date("2026-01-01T00:00:00Z"),
      end: "2026-02-01T00:00:00Z",
    }),
  ).toEqual(empty);
  await client.readMetrics("checkout");
  const first = where(fetcher, 0);
  expect(first.url.pathname).toBe(`${learning}/workflows/checkout/metrics`);
  expect(Object.fromEntries(first.url.searchParams)).toEqual({
    start: "2026-01-01T00:00:00.000Z",
    end: "2026-02-01T00:00:00.000Z",
  });
  expect([...where(fetcher, 1).url.searchParams]).toEqual([]);
  await expect(client.readMetrics("checkout", { start: "yesterday" })).rejects.toMatchObject({
    code: "INVALID_REQUEST",
  });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("asks for daily metric buckets and returns them", async () => {
  const day = {
    start: "2026-01-01T00:00:00.000Z",
    total: 2,
    completionKnown: 2,
    completed: 1,
    completionUnknown: 0,
    correctionKnown: 2,
    corrected: 0,
    correctionUnknown: 0,
  };
  const body = { ...day, completionRate: 0.5, correctionRate: 0, buckets: [day] };
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(body));
  const client = createLearningClient({ ...config, fetch: fetcher });
  const metrics = await client.readMetrics("checkout", {
    start: "2026-01-01T00:00:00Z",
    end: "2026-01-02T00:00:00Z",
    bucket: "day",
  });
  expect(metrics.buckets).toEqual([day]);
  expect(where(fetcher).url.searchParams.get("bucket")).toBe("day");
});

it("sends the Trajectory filters and returns the Learning object of a summary", async () => {
  const learningInfo = {
    workflows: [{ workflowId: "checkout", name: "Checkout" }],
    outcome: "complete",
    correction: null,
  };
  const summary = { trajectoryId: "t1", endUserId: "u", eventCount: 1, learning: learningInfo };
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ items: [summary], nextCursor: null }));
  const client = createLearningClient({ ...config, fetch: fetcher });
  const page = await client.listTrajectories({
    workflowId: "checkout",
    evalSuiteId: "suite-1",
    outcome: "incomplete",
    start: new Date("2026-01-01T00:00:00Z"),
    end: "2026-02-01T00:00:00Z",
  });
  expect(page.items[0]?.learning).toEqual(learningInfo);
  expect(Object.fromEntries(where(fetcher).url.searchParams)).toEqual({
    workflowId: "checkout",
    evalSuiteId: "suite-1",
    outcome: "incomplete",
    start: "2026-01-01T00:00:00.000Z",
    end: "2026-02-01T00:00:00.000Z",
  });
  await expect(client.listTrajectories({ end: "later" })).rejects.toMatchObject({
    code: "INVALID_REQUEST",
  });
});

// The server keeps a cursor on the last history page and on every since page.
const record = (id: string) => ({
  eventId: id,
  trajectoryId: "t1",
  position: id,
  persistedAt: "2026-01-01T00:00:00Z",
  event: {},
});
const eventsReply = (ids: string[], hasMore: boolean) =>
  Response.json({
    records: ids.map(record),
    nextCursor: `after-${ids.at(-1) ?? "none"}`,
    throughCursor: "through-3",
    hasMore,
  });

it("ends a history walk on the last page and keeps the cursor of a since poll", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementationOnce(async () => eventsReply(["1"], false))
    .mockImplementationOnce(async () => eventsReply([], false))
    .mockImplementationOnce(async () => eventsReply(["1"], true));
  const client = createLearningClient({ ...config, fetch: fetcher });
  expect((await client.listTrajectoryEvents("t1")).nextCursor).toBeNull();
  const poll = await client.listTrajectoryEvents("t1", { mode: "since", cursor: "c" });
  expect(poll).toMatchObject({ items: [], nextCursor: "after-none", hasMore: false });
  expect((await client.listTrajectoryEvents("t1", { limit: 1 })).nextCursor).toBe("after-1");
});

it("iterates every event with the first page's through cursor, as the server needs", async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async (input) => {
    const url = new URL(String(input));
    const cursor = url.searchParams.get("cursor") ?? "";
    if (cursor && url.searchParams.get("through") !== "through-3")
      throw new Error("later pages must carry through");
    return (
      { "": eventsReply(["1", "2"], true), "after-2": eventsReply(["3"], false) }[cursor] ??
      eventsReply([], false)
    );
  });
  const client = createLearningClient({ ...config, fetch: fetcher });
  const ids: string[] = [];
  for await (const event of client.iterateTrajectoryEvents("t1", { limit: 2 }))
    ids.push(event.eventId);
  expect(ids).toEqual(["1", "2", "3"]);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(Object.fromEntries(where(fetcher, 0).url.searchParams)).toEqual({
    limit: "2",
    mode: "history",
  });
});

const atifBundle = {
  trajectory: {
    schema_version: "ATIF-v1.8",
    session_id: "session-1",
    trajectory_id: "document-1",
    agent: { name: "agent", version: "1" },
    steps: [{ step_id: 1, source: "user", message: "Hello" }],
  },
  receipt: {
    source: { kind: "learning", id: "t1", digest: "abc", runId: "run-1" },
    partial: false,
    gaps: [],
    steps: [{ stepId: 1, eventIds: ["e1"] }],
    omissions: [],
    evidence: [{ eventId: "e1", kind: "user", position: "0" }],
  },
  media: {},
};

it("reads a closed Trajectory as ATIF and checks each run's bundle", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ bundles: [atifBundle, atifBundle] }));
  const client = createLearningClient({ ...config, apiKey: "project-key", fetch: fetcher });
  const result = await client.readTrajectoryAtif("t/1");
  expect(result.bundles).toEqual([atifBundle, atifBundle]);
  const call = where(fetcher);
  expect(call.method).toBe("GET");
  expect(call.url.pathname).toBe(`${project}/trajectories/t%2F1`);
  expect(Object.fromEntries(call.url.searchParams)).toEqual({ format: "atif" });
  expect(new Headers(call.init?.headers).get("authorization")).toBe("Bearer project-key");
  await expect(client.readTrajectoryAtif("")).rejects.toMatchObject({ code: "INVALID_REQUEST" });
});

it("refuses an ATIF reply that is not a list of valid bundles", async () => {
  const bad = [
    { summary: true },
    { bundles: "none" },
    { bundles: Array.from({ length: 33 }, () => atifBundle) },
    {
      bundles: [
        {
          ...atifBundle,
          receipt: { ...atifBundle.receipt, steps: [{ stepId: 9, eventIds: ["e"] }] },
        },
      ],
    },
    { bundles: [{ ...atifBundle, media: { "x.png": "eA==" } }] },
  ];
  for (const body of bad) {
    const client = createLearningClient({
      ...config,
      fetch: async () => Response.json(body),
    });
    await expect(client.readTrajectoryAtif("t1")).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    });
  }
});

it("reports an open Trajectory and an export that is too large as typed errors", async () => {
  const open = {
    code: "TRAJECTORY_NOT_SEALED",
    category: "conflict",
    retryable: true,
    title: "The Trajectory is still open. Export it as ATIF after it is closed and sealed.",
  };
  const large = { code: "TRAJECTORY_ATIF_TOO_LARGE", category: "validation", retryable: false };
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(open, { status: 409 }))
    .mockResolvedValueOnce(Response.json(large, { status: 413 }))
    // The same codes on another status are not these errors.
    .mockResolvedValueOnce(Response.json(open, { status: 400 }))
    .mockResolvedValueOnce(
      Response.json({ code: "TRAJECTORY_NOT_FOUND", retryable: false }, { status: 404 }),
    );
  const client = createLearningClient({ ...config, fetch: fetcher });
  const refused = await client.readTrajectoryAtif("t1").catch((error) => error);
  expect(refused).toMatchObject({
    code: "TRAJECTORY_NOT_SEALED",
    status: 409,
    retryable: true,
    serverCode: "TRAJECTORY_NOT_SEALED",
  });
  expect(refused.message).toBe("TRAJECTORY_NOT_SEALED");
  await expect(client.readTrajectoryAtif("t1")).rejects.toMatchObject({
    code: "TRAJECTORY_ATIF_TOO_LARGE",
    status: 413,
    retryable: false,
  });
  await expect(client.readTrajectoryAtif("t1")).rejects.toMatchObject({
    code: "REQUEST_REFUSED",
    status: 400,
  });
  await expect(client.readTrajectoryAtif("t1")).rejects.toMatchObject({
    code: "REQUEST_REFUSED",
    status: 404,
    serverCode: "TRAJECTORY_NOT_FOUND",
  });
});

it("reads the Skill draft and a checkpoint with its digest", async () => {
  const digest = "a".repeat(64);
  const draft = {
    workflowId: "checkout",
    version: 3,
    files: { "SKILL.md": "# Checkout" },
    filesDigest: digest,
  };
  const checkpoint = { ...draft, reviewerId: "user-1", filesDigest: digest };
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(draft))
    .mockResolvedValueOnce(Response.json({ ...draft, files: {}, filesDigest: null }))
    .mockResolvedValueOnce(Response.json(checkpoint));
  const client = createLearningClient({ ...config, fetch: fetcher });
  expect(await client.readSkillDraft("checkout")).toEqual(draft);
  expect((await client.readSkillDraft("checkout")).filesDigest).toBeNull();
  expect(await client.readSkillCheckpoint("checkout", { version: 3, filesDigest: digest })).toEqual(
    checkpoint,
  );
  expect(where(fetcher, 0).url.pathname).toBe(`${learning}/workflows/checkout/skill`);
  const last = where(fetcher, 2);
  expect(last.url.pathname).toBe(`${learning}/workflows/checkout/checkpoints/3`);
  expect(last.url.searchParams.get("filesDigest")).toBe(digest);
  await expect(
    client.readSkillCheckpoint("checkout", { version: -1, filesDigest: digest }),
  ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
});

it("reads Project Graph entries by revision, with `entries` returned as `items`", async () => {
  const entry = {
    ...locator,
    shard: 0,
    sourceEventIds: ["e1"],
    kind: "action",
    actionId: "a1",
    action: "click buy",
    outcome: "confirmed",
    result: "order placed",
  };
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ revision: 7, entries: [entry], nextCursor: "g2" }))
    .mockResolvedValueOnce(Response.json({ revision: 7, entries: [], nextCursor: null }));
  const client = createLearningClient({ ...config, fetch: fetcher });
  const first = await client.readProjectGraph({ limit: 1 });
  expect(first).toEqual({ revision: 7, items: [entry], nextCursor: "g2" });
  await client.readProjectGraph({ revision: first.revision, cursor: first.nextCursor ?? "" });
  expect(where(fetcher, 0).url.pathname).toBe(`${learning}/project-graph`);
  expect(Object.fromEntries(where(fetcher, 1).url.searchParams)).toEqual({
    revision: "7",
    cursor: "g2",
  });
});

it("reads Trajectories and their events from the Project's trajectory routes", async () => {
  const summary = {
    trajectoryId: "3f2b8c1e-5d4a-4b7e-9c10-0a1b2c3d4e5f",
    projectId: "42",
    endUserId: "user-1",
    endUserName: null,
    createdAt: "2026-01-01T00:00:00Z",
    firstEventAt: null,
    lastEventAt: null,
    closure: null,
    eventCount: 0,
    droppedCount: 0,
    rejectedCount: 0,
  };
  const record = {
    eventId: "e1",
    trajectoryId: summary.trajectoryId,
    position: "p1",
    persistedAt: "2026-01-01T00:00:00Z",
    event: { type: "CUSTOM" },
  };
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ items: [summary], nextCursor: null }))
    .mockResolvedValueOnce(Response.json(summary))
    .mockResolvedValueOnce(
      Response.json({ records: [record], nextCursor: "n1", throughCursor: "t1", hasMore: true }),
    );
  const client = createLearningClient({ ...config, fetch: fetcher });
  expect((await client.listTrajectories({ closed: true, search: "user-1" })).items).toEqual([
    summary,
  ]);
  expect(await client.readTrajectory(summary.trajectoryId)).toEqual(summary);
  expect(
    await client.listTrajectoryEvents(summary.trajectoryId, { order: "desc", limit: 1 }),
  ).toEqual({ items: [record], nextCursor: "n1", throughCursor: "t1", hasMore: true });
  const list = where(fetcher, 0);
  expect(list.url.pathname).toBe(`${project}/trajectories`);
  expect(Object.fromEntries(list.url.searchParams)).toEqual({ closed: "true", search: "user-1" });
  expect(where(fetcher, 2).url.pathname).toBe(
    `${project}/trajectories/${summary.trajectoryId}/events`,
  );
  expect(Object.fromEntries(where(fetcher, 2).url.searchParams)).toEqual({
    order: "desc",
    limit: "1",
  });
});

it("refuses malformed replies and surfaces the server's code and retry flag", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: { items: [], nextCursor: null } }))
    .mockResolvedValueOnce(Response.json({ items: [], nextCursor: undefined }))
    .mockResolvedValueOnce(Response.json({ revision: "7", entries: [], nextCursor: null }))
    .mockResolvedValueOnce(
      Response.json({ code: "LEARNING_NOT_ENABLED", retryable: false }, { status: 403 }),
    )
    .mockResolvedValueOnce(
      Response.json({ code: "RATE_LIMIT_EXCEEDED", retryable: true }, { status: 429 }),
    );
  const client = createLearningClient({ ...config, fetch: fetcher });
  // A `{data}` envelope is gone from the v2 contract, so it is not unwrapped.
  await expect(client.listWorkflows()).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  await expect(client.listInsights("w")).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  await expect(client.readProjectGraph()).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  await expect(client.readWorkflow("w")).rejects.toMatchObject({
    code: "REQUEST_REFUSED",
    status: 403,
    serverCode: "LEARNING_NOT_ENABLED",
    retryable: false,
  });
  await expect(client.readWorkflow("w")).rejects.toMatchObject({
    code: "REQUEST_REFUSED",
    status: 429,
    retryable: true,
  });
  await expect(client.readWorkflow("")).rejects.toMatchObject({ code: "INVALID_REQUEST" });
});

it("exposes no Recording reads, and never requests a recordings route", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(async () =>
      Response.json({ items: [], nextCursor: null, records: [], entries: [], citations: [] }),
    );
  const client = createLearningClient({ ...config, fetch: fetcher });
  expect(Object.keys(client).filter((name) => /recording/iu.test(name))).toEqual([]);
  await client.listWorkflows();
  await client.listTrajectories();
  for (const [url] of fetcher.mock.calls) expect(String(url)).not.toMatch(/recording/iu);
});

it("asks a token provider on every request, for a user or federated token", async () => {
  const tokens = ["a", "b"];
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(async () => Response.json({ items: [], nextCursor: null }));
  const client = createLearningClient({
    ...config,
    apiKey: async () => tokens.shift() ?? "",
    fetch: fetcher,
  });
  await client.listWorkflows();
  await client.listWorkflows();
  expect(
    fetcher.mock.calls.map(([, init]) => new Headers(init?.headers).get("authorization")),
  ).toEqual(["Bearer a", "Bearer b"]);
  await expect(client.listWorkflows()).rejects.toMatchObject({ code: "CREDENTIAL_UNAVAILABLE" });
  expect(() => createLearningClient({ ...config, projectId: "proj" })).toThrow("INVALID_CONFIG");
});

it("reads every Learning output with a Project key, as the contract's runtimeApiKey allows", async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () =>
    Response.json({
      items: [],
      entries: [],
      records: [],
      nextCursor: null,
      revision: 1,
      throughCursor: null,
      hasMore: false,
      total: 0,
      completionRate: null,
      correctionRate: null,
      workflowId: "w",
      version: 1,
      files: {},
      filesDigest: null,
      reviewerId: "r",
      trajectoryId: "t",
      endUserId: "u",
      eventCount: 0,
      acceptance: "accepted",
      mergedInto: null,
      source: null,
      citations: [],
      bundles: [],
    }),
  );
  const client = createLearningClient({ ...config, apiKey: "project-key", fetch: fetcher });
  const reads = [
    () => client.listWorkflows(),
    () => client.readWorkflow("w"),
    () => client.readWorkflowAcceptance("w"),
    () => client.listOccurrences("w"),
    () => client.readWorkflowEvidence("w"),
    () => client.listInsights("w"),
    () => client.listProjectInsights(),
    () => client.readMetrics("w"),
    () => client.readSkillDraft("w"),
    () => client.readSkillCheckpoint("w", { version: 1, filesDigest: "d" }),
    () => client.readProjectGraph(),
    () => client.listTrajectories(),
    () => client.readTrajectory("t"),
    () => client.readTrajectoryAtif("t"),
    () => client.listTrajectoryEvents("t"),
  ];
  for (const read of reads) await read();
  expect(fetcher).toHaveBeenCalledTimes(reads.length);
  for (const [, init] of fetcher.mock.calls)
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer project-key");
});

it("walks every page with paginate, through an empty page and over a real HTTP server", async () => {
  const pages: Record<string, unknown> = {
    "": { items: [{ workflowId: "a" }], nextCursor: "c1" },
    c1: { items: [], nextCursor: "c2" },
    c2: { items: [{ workflowId: "b" }, { workflowId: "c" }], nextCursor: null },
  };
  const seen: string[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "", "http://x");
    seen.push(`${url.pathname}?${url.searchParams}`);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(pages[url.searchParams.get("cursor") ?? ""]));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing local port");
  try {
    const client = createLearningClient({
      ...config,
      appApiUrl: `http://127.0.0.1:${address.port}`,
    });
    const ids: string[] = [];
    for await (const item of paginate((page) => client.listWorkflows(page), { limit: 2 }))
      ids.push((item as { workflowId: string }).workflowId);
    expect(ids).toEqual(["a", "b", "c"]);
    expect(seen).toEqual([
      `${learning}/workflows?limit=2`,
      `${learning}/workflows?cursor=c1&limit=2`,
      `${learning}/workflows?cursor=c2&limit=2`,
    ]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("refuses a cursor that repeats, so a faulty server cannot loop the iterator", async () => {
  const list = async () => ({ items: [1], nextCursor: "same" });
  const seen: number[] = [];
  await expect(
    (async () => {
      for await (const item of paginate(list)) seen.push(item);
    })(),
  ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  expect(seen).toEqual([1, 1]);
});

it("passes the caller's limit and signal on every page of paginate", async () => {
  const signal = new AbortController().signal;
  const list = vi
    .fn<(page: { cursor?: string; limit?: number; signal?: AbortSignal }) => Promise<never>>()
    .mockResolvedValueOnce({ items: [], nextCursor: "n" } as never)
    .mockResolvedValueOnce({ items: [], nextCursor: null } as never);
  for await (const _ of paginate(list, { limit: 3, signal })) void _;
  expect(list.mock.calls).toEqual([[{ limit: 3, signal }], [{ limit: 3, signal, cursor: "n" }]]);
});

const projectInsight = (id: string, workflowId: string | null) => ({
  insightId: id,
  workflowId,
  kind: "procedure",
  finding: `finding ${id}`,
  sourceEventIds: ["e1"],
  assessorVersion: "assessor-1",
  graphRevision: 1,
  ...locator,
});

it("reads one page of Project Insights, with a null Workflow for unnamed work", async () => {
  const items = [projectInsight("i1", "checkout"), projectInsight("i2", null)];
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ items, nextCursor: "c2" }));
  const client = createLearningClient({ ...config, fetch: fetcher });
  expect(await client.listProjectInsights({ cursor: "c1", limit: 2 })).toEqual({
    items,
    nextCursor: "c2",
  });
  const request = where(fetcher);
  expect(request.method).toBe("GET");
  expect(request.url.pathname).toBe(`${learning}/insights`);
});

it("encodes the Project Insights filter, cursor and limit as query parameters", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(async () => Response.json({ items: [], nextCursor: null }));
  const client = createLearningClient({ ...config, fetch: fetcher });
  await client.listProjectInsights({ workflowId: "a b&c=d", cursor: "x/y+z=", limit: 100 });
  await client.listProjectInsights();
  const first = where(fetcher, 0).url.searchParams;
  expect(Object.fromEntries(first)).toEqual({
    workflowId: "a b&c=d",
    cursor: "x/y+z=",
    limit: "100",
  });
  expect(where(fetcher, 0).url.search).not.toContain("&c=d&");
  expect(where(fetcher, 1).url.search).toBe("");
});

it("iterates every Project Insight to the server's last-page cursor, with the same filter and limit", async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async (input) => {
    const url = new URL(String(input));
    const cursor = url.searchParams.get("cursor") ?? "";
    const pages: Record<string, unknown> = {
      "": { items: [projectInsight("i1", "w"), projectInsight("i2", "w")], nextCursor: "after-i2" },
      // An empty page in the middle is not the end.
      "after-i2": { items: [], nextCursor: "after-i2b" },
      "after-i2b": { items: [projectInsight("i3", "w")], nextCursor: null },
    };
    return Response.json(pages[cursor] ?? { items: [], nextCursor: null });
  });
  const client = createLearningClient({ ...config, fetch: fetcher });
  const ids: string[] = [];
  for await (const insight of client.iterateProjectInsights({ workflowId: "w", limit: 2 }))
    ids.push(insight.insightId);
  expect(ids).toEqual(["i1", "i2", "i3"]);
  expect(fetcher).toHaveBeenCalledTimes(3);
  for (const [index, cursor] of [undefined, "after-i2", "after-i2b"].entries()) {
    const params = Object.fromEntries(where(fetcher, index).url.searchParams);
    expect(params).toEqual({ workflowId: "w", limit: "2", ...(cursor ? { cursor } : {}) });
  }
});

it("refuses a Project Insights walk whose cursor repeats", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(async () => Response.json({ items: [], nextCursor: "same" }));
  const client = createLearningClient({ ...config, fetch: fetcher });
  await expect(async () => {
    for await (const _ of client.iterateProjectInsights()) void _;
  }).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
});

it("maps Project Insights refusals: a denied caller, a missing license and a bad reply", async () => {
  const refuse = (status: number, code: string, retryable: boolean) =>
    Response.json({ code, retryable }, { status });
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(refuse(403, "ORG_ACCESS_DENIED", false))
    .mockResolvedValueOnce(refuse(503, "MARKETPLACE_LICENSE_REQUIRED", false))
    .mockResolvedValueOnce(refuse(400, "VALIDATION_ERROR", false))
    .mockResolvedValueOnce(Response.json({ items: [projectInsight("i1", null)] }));
  const client = createLearningClient({ ...config, fetch: fetcher });
  await expect(client.listProjectInsights()).rejects.toMatchObject({
    code: "REQUEST_REFUSED",
    status: 403,
    serverCode: "ORG_ACCESS_DENIED",
    retryable: false,
  });
  await expect(client.listProjectInsights()).rejects.toMatchObject({
    code: "REQUEST_REFUSED",
    status: 503,
    serverCode: "MARKETPLACE_LICENSE_REQUIRED",
  });
  await expect(client.listProjectInsights({ cursor: "stale" })).rejects.toMatchObject({
    code: "REQUEST_REFUSED",
    status: 400,
    serverCode: "VALIDATION_ERROR",
  });
  await expect(client.listProjectInsights()).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
});
