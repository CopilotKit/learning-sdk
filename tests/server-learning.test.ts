import { createLearningSdk, ingestAtif } from "learning-sdk";
import { expect, it } from "vitest";
import { fakeIntelligence, ROOT } from "./support/fake-intelligence";

const workflow = {
  workflowId: "checkout",
  version: 2,
  capabilities: [],
  acceptance: "accepted",
  name: "Checkout",
};

it("awaits one page or iterates every page, through empty pages", async () => {
  const pages: Record<string, unknown> = {
    "": { items: [workflow], nextCursor: "a" },
    a: { items: [], nextCursor: "b" },
    b: { items: [{ ...workflow, workflowId: "refund" }], nextCursor: null },
  };
  const { fetch, calls } = fakeIntelligence({
    [`GET ${ROOT}/learning/workflows`]: ({ url }) =>
      Response.json(pages[url.searchParams.get("cursor") ?? ""]),
  });
  const learning = createLearningSdk({ apiKey: "key", fetch });
  const first = await learning.workflows.list({ limit: 10 });
  expect(first).toEqual(pages[""]);
  const ids: string[] = [];
  for await (const item of learning.workflows.list({ limit: 10 })) ids.push(item.workflowId);
  expect(ids).toEqual(["checkout", "refund"]);
  const pageCalls = calls.filter((call) => call.url.pathname.endsWith("/workflows"));
  expect(pageCalls.map((call) => call.url.searchParams.get("limit"))).toEqual([
    "10",
    "10",
    "10",
    "10",
  ]);
  expect((await learning.workflows.list({ cursor: "b" })).items[0]?.workflowId).toBe("refund");
});

it("refuses a cursor that repeats and a page that is not a page", async () => {
  let body: unknown = { items: [], nextCursor: "same" };
  const { fetch } = fakeIntelligence({
    [`GET ${ROOT}/learning/workflows`]: () => Response.json(body),
  });
  const learning = createLearningSdk({ apiKey: "key", fetch });
  const walk = async () => {
    for await (const _ of learning.workflows.list()) void _;
  };
  await expect(walk()).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  body = { workflows: [] };
  await expect(learning.workflows.list()).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
});

it("reads a Workflow, its occurrences, citations and metrics", async () => {
  const base = `${ROOT}/learning/workflows/checkout`;
  const { fetch, calls } = fakeIntelligence({
    [`GET ${base}`]: () => Response.json(workflow),
    [`GET ${base}/occurrences`]: () =>
      Response.json({
        items: [
          {
            occurrenceId: "o1",
            workflowId: "checkout",
            assessmentId: "a1",
            included: true,
            completion: "completed",
            correction: "unknown",
            reviewVersion: 0,
          },
        ],
        nextCursor: null,
      }),
    [`GET ${base}/evidence`]: () =>
      Response.json({
        source: null,
        citations: [{ eventId: "e1", sourceId: "s", trajectoryId: "t", revisionId: "r" }],
        nextCursor: null,
      }),
    [`GET ${base}/metrics`]: () =>
      Response.json({ total: 3, completionRate: null, correctionRate: 0.5 }),
  });
  const learning = createLearningSdk({ apiKey: "key", fetch });
  expect(await learning.workflows.get("checkout")).toEqual(workflow);
  expect((await learning.workflows.listAttempts("checkout")).items).toHaveLength(1);
  expect(await learning.workflows.listCitations("checkout")).toEqual({
    source: null,
    items: [{ eventId: "e1", sourceId: "s", trajectoryId: "t", revisionId: "r" }],
    nextCursor: null,
  });
  const metrics = await learning.workflows.getMetrics("checkout", {
    start: new Date("2026-01-01T00:00:00Z"),
    end: "2026-02-01T00:00:00Z",
    bucket: "day",
  });
  expect(metrics.completionRate).toBeNull();
  expect(Object.fromEntries(calls.at(-1)?.url.searchParams ?? [])).toEqual({
    start: "2026-01-01T00:00:00.000Z",
    end: "2026-02-01T00:00:00.000Z",
    bucket: "day",
  });
  await expect(
    learning.workflows.getMetrics("checkout", { start: "not a time" }),
  ).rejects.toMatchObject({
    code: "INVALID_ARGUMENT",
  });
});

it("lists Insights in one list, with the filter and limit on every page", async () => {
  const { fetch, calls } = fakeIntelligence({
    [`GET ${ROOT}/learning/insights`]: ({ url }) =>
      Response.json(
        url.searchParams.get("cursor")
          ? { items: [{ insightId: "i2", finding: "b", workflowId: "checkout" }], nextCursor: null }
          : { items: [{ insightId: "i1", finding: "a", workflowId: null }], nextCursor: "next" },
      ),
  });
  const learning = createLearningSdk({ apiKey: "key", fetch });
  const insights = [];
  for await (const insight of learning.insights.list({ workflowId: "checkout", limit: 5 }))
    insights.push(insight);
  expect(insights.map((insight) => insight.workflowId)).toEqual([null, "checkout"]);
  for (const call of calls.filter((c) => c.url.pathname.endsWith("/insights"))) {
    expect(call.url.searchParams.get("workflowId")).toBe("checkout");
    expect(call.url.searchParams.get("limit")).toBe("5");
  }
});

it("reads a Skill and a checkpoint with the expected digest", async () => {
  const base = `${ROOT}/learning/workflows/checkout`;
  const skill = {
    workflowId: "checkout",
    version: 3,
    files: { "SKILL.md": "x" },
    filesDigest: "d".repeat(64),
  };
  const { fetch, calls } = fakeIntelligence({
    [`GET ${base}/skill`]: () => Response.json(skill),
    [`GET ${base}/checkpoints/3`]: () => Response.json({ ...skill, reviewerId: "r" }),
  });
  const learning = createLearningSdk({ apiKey: "key", fetch });
  expect(await learning.skills.getDraft("checkout")).toEqual(skill);
  await learning.skills.getCheckpoint("checkout", { version: 3, filesDigest: "d".repeat(64) });
  expect(calls.at(-1)?.url.searchParams.get("filesDigest")).toBe("d".repeat(64));
  await expect(
    learning.skills.getCheckpoint("checkout", { version: -1, filesDigest: "d".repeat(64) }),
  ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
});

it("pins every graph page to the first page's revision", async () => {
  const { fetch, calls } = fakeIntelligence({
    [`GET ${ROOT}/learning/project-graph`]: ({ url }) =>
      Response.json(
        url.searchParams.get("cursor")
          ? { revision: 9, entries: [{ kind: "gap" }], nextCursor: null }
          : { revision: 9, entries: [{ kind: "state" }], nextCursor: "c" },
      ),
  });
  const learning = createLearningSdk({ apiKey: "key", fetch });
  const kinds = [];
  for await (const entry of learning.graph.list()) kinds.push(entry.kind);
  expect(kinds).toEqual(["state", "gap"]);
  const graphCalls = calls.filter((call) => call.url.pathname.endsWith("/project-graph"));
  expect(graphCalls.map((call) => call.url.searchParams.get("revision"))).toEqual([null, "9"]);
});

it("returns Trajectories with userId, and walks events pinned to the first page", async () => {
  const wire = {
    trajectoryId: "t1",
    projectId: "42",
    endUserId: "user_7",
    endUserName: "Ada",
    eventCount: 2,
  };
  const { fetch, calls } = fakeIntelligence({
    [`GET ${ROOT}/trajectories`]: () => Response.json({ items: [wire], nextCursor: null }),
    [`GET ${ROOT}/trajectories/t1`]: () => Response.json(wire),
    [`GET ${ROOT}/trajectories/t1/events`]: ({ url }) =>
      Response.json(
        url.searchParams.get("cursor")
          ? {
              records: [{ eventId: "e2" }],
              nextCursor: "after-end",
              throughCursor: "end",
              hasMore: false,
            }
          : {
              records: [{ eventId: "e1", sourceId: "s", trajectoryId: "t", revisionId: "r" }],
              nextCursor: "p2",
              throughCursor: "end",
              hasMore: true,
            },
      ),
  });
  const learning = createLearningSdk({ apiKey: "key", fetch });
  const listed = await learning.trajectories.list({ closed: true, outcome: "complete" });
  expect(listed.items[0]).toEqual({
    trajectoryId: "t1",
    projectId: "42",
    userId: "user_7",
    userName: "Ada",
    eventCount: 2,
  });
  expect(calls.at(-1)?.url.searchParams.get("closed")).toBe("true");
  expect((await learning.trajectories.get("t1")).userId).toBe("user_7");
  const ids = [];
  for await (const event of learning.trajectories.listEvents("t1")) ids.push(event.eventId);
  expect(ids).toEqual(["e1", "e2"]);
  const eventCalls = calls.filter((call) => call.url.pathname.endsWith("/events"));
  expect(eventCalls.map((call) => call.url.searchParams.get("through"))).toEqual([null, "end"]);
  expect(eventCalls.every((call) => call.url.searchParams.get("mode") === "history")).toBe(true);
});

it("reads ATIF and reports an open or oversized Trajectory as typed errors", async () => {
  const bundle = ingestAtif(
    new TextEncoder().encode(
      JSON.stringify({
        schema_version: "ATIF-v1.8",
        agent: { name: "agent", version: "1" },
        steps: [{ step_id: 1, source: "agent", message: "done" }],
      }),
    ),
  );
  let reply = Response.json({ bundles: [bundle] });
  const { fetch, calls } = fakeIntelligence({ [`GET ${ROOT}/trajectories/t1`]: () => reply });
  const learning = createLearningSdk({ apiKey: "key", fetch });
  expect((await learning.trajectories.getAtif("t1")).bundles).toHaveLength(1);
  expect(calls.at(-1)?.url.searchParams.get("format")).toBe("atif");
  reply = Response.json({ code: "TRAJECTORY_NOT_SEALED" }, { status: 409 });
  await expect(learning.trajectories.getAtif("t1")).rejects.toMatchObject({
    code: "TRAJECTORY_NOT_SEALED",
    retryable: true,
  });
  reply = Response.json({ code: "TRAJECTORY_ATIF_TOO_LARGE" }, { status: 413 });
  await expect(learning.trajectories.getAtif("t1")).rejects.toMatchObject({
    code: "TRAJECTORY_TOO_LARGE",
  });
  reply = Response.json({ bundles: [{ trajectory: {} }] });
  await expect(learning.trajectories.getAtif("t1")).rejects.toMatchObject({
    code: "INVALID_RESPONSE",
  });
});
