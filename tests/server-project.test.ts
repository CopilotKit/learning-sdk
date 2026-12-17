import { createLearningSdk, type EvalReview } from "learning-sdk";
import { expect, it } from "vitest";
import { fakeIntelligence, ROOT } from "./support/fake-intelligence";

const access = { accessToken: "member", organizationId: "org_1", projectId: "42" };
const endpoint = `${ROOT}/learning`;
const workflow = `${endpoint}/workflows/review`;
const version = { workflowId: "review", version: 2 };
const definition = {
  origin: "description",
  name: "Review",
  description: "",
  outcome: "Review visible",
  conditions: ["No posting previews"],
  humanDecisions: ["Approve before posting"],
  capabilities: [{ name: "Read diff", guidance: "Use the repo diff" }],
} as const;
const change = { idempotencyKey: "choice-2", expectedVersion: 2 };

it("posts just the definition and keeps capabilities and their stable identity when saving a read Workflow", async () => {
  const ref = "a".repeat(64);
  const { fetch, calls } = fakeIntelligence({
    [`POST ${endpoint}/workflows`]: () => Response.json(version, { status: 201 }),
    [`GET ${workflow}`]: () =>
      Response.json({
        ...version,
        ...definition,
        capabilities: [{ name: "Inspect", capabilityRef: ref }],
        source: null,
        acceptance: "accepted",
        mergedInto: null,
        skillGeneration: "running",
      }),
    [`PUT ${workflow}`]: () => Response.json({ ...version, version: 3 }),
  });
  const client = createLearningSdk({ ...access, fetch });
  await client.workflows.create(
    { ...definition, workflowId: "review" },
    { idempotencyKey: "create" },
  );
  const read = await client.workflows.get("review");
  expect(read.skillGeneration).toBe("running");
  await client.workflows.save(read.workflowId, { ...read, name: "Check a change" }, change);
  expect(calls[0]?.body).toEqual({ ...definition, workflowId: "review" });
  expect(calls[0]?.headers.has("if-match")).toBe(false);
  expect(calls[2]?.body).toEqual({
    ...definition,
    name: "Check a change",
    capabilities: [{ name: "Inspect", capabilityRef: ref }],
  });
  expect(calls[2]?.headers.get("if-match")).toBe('"2"');
  expect(calls[2]?.headers.get("idempotency-key")).toBe("choice-2");
});

it("keeps search and attempt filters through pagination and corrects a single assessment with its reviewed version", async () => {
  const correction = `${endpoint}/assessments/a1/occurrences/o1/correction`;
  const attempt = {
    workflowId: "review",
    occurrenceId: "o1",
    assessmentId: "a1",
    goalLabel: "Review 127",
    definitionVersion: 2,
    assessorVersion: "judge-1",
    completion: "completed",
    correction: "unknown",
    reasons: { completion: "Published on 127" },
    reviewVersion: 0,
    included: true,
  };
  const review = {
    completion: "completed",
    correction: "uncorrected",
    reason: "Required approval",
    included: true,
  } as const;
  const { fetch, calls } = fakeIntelligence({
    [`GET ${endpoint}/workflows`]: () => Response.json({ items: [], nextCursor: null }),
    [`GET ${workflow}/occurrences`]: ({ url }) =>
      Response.json(
        url.searchParams.has("cursor")
          ? { items: [attempt], nextCursor: null }
          : { items: [], nextCursor: "c" },
      ),
    [`GET ${correction}`]: () =>
      Response.json({
        version: 0,
        completion: "completed",
        correction: "unknown",
        included: true,
        reason: null,
        reviewerId: null,
        reviewedAt: null,
      }),
    [`PUT ${correction}`]: () =>
      Response.json({ assessmentId: "a1", occurrenceId: "o1", version: 1, graphRevision: 4 }),
  });
  const client = createLearningSdk({ ...access, fetch });
  await client.workflows.list({ search: "Review" });
  expect(calls[0]?.url.searchParams.get("q")).toBe("Review");
  const found = [];
  for await (const entry of client.workflows.listAttempts("review", {
    inclusion: "included",
    start: "2026-12-01",
    end: "2026-12-02",
  }))
    found.push(entry);
  expect(found).toEqual([attempt]);
  expect(calls[2]?.url.searchParams.get("start")).toBe("2026-12-01T00:00:00.000Z");
  expect(calls[2]?.url.searchParams.get("inclusion")).toBe("included");
  const prior = await client.attempts.getCorrection(attempt);
  expect(
    await client.attempts.correct(attempt, review, {
      idempotencyKey: "correction",
      expectedVersion: prior.version,
    }),
  ).toMatchObject({ graphRevision: 4 });
  expect(calls.at(-1)?.body).toEqual(review);
  expect(calls.at(-1)?.headers.get("if-match")).toBe('"0"');
});

it("separates the Project Graph from Workflow teaching and rejects a Project key before sending account-only requests", async () => {
  const { fetch, calls } = fakeIntelligence({
    [`GET ${workflow}/graph`]: () =>
      Response.json({
        workflowId: "review",
        graphVersion: 1,
        activities: [],
        transitions: [],
        teaching: [{ statement: "Confirm before posting" }],
        uncertainties: [],
      }),
    [`GET ${workflow}/acceptance`]: () =>
      Response.json({ acceptance: "suggested", mergedInto: null, version: 2 }),
  });
  const client = createLearningSdk({ apiKey: "key", fetch });
  await expect(client.workflows.withdraw("review", change)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await expect(client.workflows.getGraph("review")).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(calls).toHaveLength(0);
  expect((await client.workflows.getAcceptance("review")).acceptance).toBe("suggested");
  const member = createLearningSdk({ ...access, fetch });
  expect((await member.workflows.getGraph("review")).teaching[0]?.statement).toBe(
    "Confirm before posting",
  );
  await expect(member.workflows.withdraw("..", change)).rejects.toMatchObject({
    code: "INVALID_ARGUMENT",
  });
  await expect(
    member.workflows.withdraw("review", { ...change, idempotencyKey: "\n" }),
  ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  expect(calls.at(-1)?.method).toBe("GET");
});

it("returns null while the verified test event is absent and refuses a malformed response", async () => {
  const id = crypto.randomUUID();
  const event = {
    eventId: "e1",
    trajectoryId: "t1",
    position: "1",
    persistedAt: "2026-12-01T00:00:00Z",
    event: { name: "review.saved" },
  };
  const replies = [{ record: null }, { record: event }, {}];
  const { fetch, calls } = fakeIntelligence({
    [`GET ${ROOT}/trajectory-setup-tests/${id}`]: () => Response.json(replies.shift()),
  });
  const client = createLearningSdk({ ...access, fetch });
  const read = () => client.trajectories.getSetupEvent(id, "review.saved");
  expect(await read()).toBeNull();
  expect(await read()).toEqual(event);
  await expect(read()).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  expect(calls[0]?.url.searchParams.get("eventName")).toBe("review.saved");
});

it("sends versioned decisions and never retries a stale or destructive action", async () => {
  const { fetch, calls } = fakeIntelligence({
    [`PUT ${workflow}/acceptance`]: () => Response.json(version),
    [`POST ${workflow}/merges`]: () => Response.json({ code: "VERSION_CONFLICT" }, { status: 412 }),
    [`DELETE ${workflow}`]: () => new Response(null, { status: 204 }),
  });
  const client = createLearningSdk({ ...access, fetch });
  await client.workflows.setAcceptance("review", "dismissed", change);
  await expect(
    client.workflows.merge("review", "check", { ...change, idempotencyKey: "merge" }),
  ).rejects.toMatchObject({ code: "CONFLICT", retryable: false });
  await client.workflows.withdraw("review", { ...change, idempotencyKey: "remove" });
  expect(calls.map((call) => call.body)).toEqual([
    { acceptance: "dismissed" },
    { destinationWorkflowId: "check" },
    undefined,
  ]);
  expect(calls.map((call) => call.headers.get("if-match"))).toEqual(['"2"', '"2"', '"2"']);
});

it("reads unchanged draft markers, then saves, inspects and reverses an edit without publishing", async () => {
  const marker = { ...version, durableSeq: 14 };
  const files = { "SKILL.md": "Check the diff", "examples/a.md": "Only review public files." };
  const changeId = crypto.randomUUID();
  const detail = {
    changeId,
    kind: "human",
    reason: "Specify what to inspect",
    resultVersion: 3,
    affectsAuthoredContent: true,
    before: {},
    after: files,
    evidence: [],
  };
  const { fetch, calls } = fakeIntelligence({
    [`POST ${endpoint}/skill-draft-queries`]: ({ body }) =>
      Response.json(
        (body as { cursor?: string }).cursor
          ? { items: [{ ...marker, files: null }], nextCursor: null }
          : { items: [], nextCursor: "more" },
      ),
    [`PUT ${workflow}/skill`]: () =>
      Response.json({ ...version, version: 3, filesDigest: "a".repeat(64) }),
    [`GET ${workflow}/skill/changes`]: () => Response.json({ items: [detail], nextCursor: null }),
    [`GET ${workflow}/skill/changes/${changeId}`]: () => Response.json(detail),
    [`POST ${workflow}/skill/revisions`]: () =>
      Response.json({ ...version, version: 4, filesDigest: null }),
  });
  const { skills } = createLearningSdk({ ...access, fetch });
  const known = [{ ...marker, files }];
  const pages = [];
  for await (const snapshot of skills.listDrafts({ known })) pages.push(snapshot);
  expect(pages).toEqual([{ ...marker, files: null }]);
  expect(calls.map((c) => c.body)).toEqual([
    { known: [marker] },
    { known: [marker], cursor: "more" },
  ]);
  await expect(skills.listDrafts({ known: Array(33).fill(marker) })).rejects.toMatchObject({
    code: "INVALID_ARGUMENT",
  });
  const draft = { ...version, filesDigest: null, files: { ...files, "SKILL.md": "original" } };
  const saved = await skills.save(
    draft,
    { "SKILL.md": files["SKILL.md"] },
    { idempotencyKey: "edit-2" },
  );
  expect(calls.at(-1)?.body).toEqual({ files });
  expect(calls.at(-1)?.headers.get("if-match")).toBe('"2"');
  expect(draft.files["SKILL.md"]).toBe("original");
  const history = await skills.listChanges("review");
  const entry = await skills.getChange("review", history.items[0]?.changeId ?? "");
  expect(entry.after).toEqual(files);
  const undone = await skills.recover("review", "undo", entry.changeId, {
    expectedVersion: saved.version,
    idempotencyKey: "undo-3",
  });
  expect(undone.version).toBe(4);
  expect(calls.at(-1)?.body).toEqual({ action: "undo", changeId });
  expect(calls.at(-1)?.headers.get("if-match")).toBe('"3"');
});

it("rejects a checkpoint that does not match both reviewed identifiers", async () => {
  const filesDigest = "a".repeat(64);
  const { fetch } = fakeIntelligence({
    [`GET ${workflow}/checkpoints/2`]: () =>
      Response.json({
        ...version,
        files: { "SKILL.md": "draft" },
        reviewerId: "me",
        filesDigest: "b".repeat(64),
      }),
  });
  await expect(
    createLearningSdk({ apiKey: "key", fetch }).skills.getCheckpoint("review", {
      version: 2,
      filesDigest,
    }),
  ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
});

it("keeps an unread Insight tied to the reviewed content even across a conflict", async () => {
  const etag = `"${"a".repeat(64)}"`;
  const path = `${endpoint}/insight-inbox`;
  const state = { lineageId: "line", contentVersion: "v1", read: false, readAt: null, etag };
  const { fetch, calls } = fakeIntelligence({
    [`GET ${path}`]: () =>
      Response.json({
        items: [{ ...state, insightId: "i1", excerpt: "Check changes" }],
        nextCursor: null,
      }),
    [`GET ${path}/counts`]: () =>
      Response.json({ projectUnread: null, filteredUnread: null, filteredTotal: null }),
    [`GET ${path}/line/read-state`]: () => Response.json(state),
    [`PUT ${path}/line/read-state`]: () =>
      Response.json({ code: "PRECONDITION_FAILED" }, { status: 412 }),
  });
  const { inbox } = createLearningSdk({ ...access, fetch });
  await inbox.list({ unreadOnly: true, unassigned: true });
  expect((await inbox.getCounts({ unassigned: true })).projectUnread).toBeNull();
  expect(Object.fromEntries(calls[0]?.url.searchParams ?? [])).toEqual({
    unreadOnly: "true",
    unassigned: "true",
  });
  const reviewed = await inbox.getReadState("line");
  await expect(
    inbox.setReadState("line", true, { idempotencyKey: "read-v1", ifMatch: reviewed.etag }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(calls).toHaveLength(4);
  expect(calls[3]?.headers.get("if-match")).toBe(etag);
  expect(calls[3]?.body).toEqual({ read: true });
});

it("distinguishes unknown coverage, pins the Eval revision and drills into criteria in the same window", async () => {
  const revision = { suiteId: "changes", revision: 2, name: "Code review", caseCount: 1 };
  const review: EvalReview = {
    reviewer: "pm",
    reviewedAt: "2026-12-01T12:00:00Z",
    note: "Rechecked the diff",
    verdict: "label-wrong",
    expected: "Request approval",
  };
  const content = {
    name: revision.name,
    cases: [{ id: "approved", input: "diff", attempts: [{ id: "a1", reviews: [review] }] }],
  };
  const criterion = { ...revision, criterionRef: "mapped-case" };
  const row = {
    workflowId: "review",
    criteria: [criterion],
    criteriaNextCursor: "more",
    suggestions: [],
    coverage: "partial",
  };
  const path = `${endpoint}/eval-suites/changes/revisions`;
  const { fetch, calls } = fakeIntelligence({
    [`POST ${path}`]: () => Response.json(revision),
    [`GET ${path}/2`]: () =>
      Response.json({
        ...revision,
        provenance: { format: "native" },
        cases: [{ ...content.cases[0], criteria: [], mappings: [] }],
        nextCursor: null,
      }),
    [`GET ${endpoint}/eval-coverage`]: ({ url }) =>
      Response.json(
        url.searchParams.has("workflowId")
          ? { status: "available", items: [row], nextCursor: null }
          : { status: "unknown", items: [], nextCursor: null },
      ),
    [`GET ${path}/2/attempts`]: () => Response.json({ items: [], nextCursor: null }),
    [`PUT ${endpoint}/eval-insights/a/dismissal`]: () =>
      Response.json({ insightId: "a", dismissed: true }),
  });
  const { evals } = createLearningSdk({ ...access, fetch });
  const imported = await evals.importRevision("changes", 2, content, { idempotencyKey: "import" });
  expect(calls[0]?.body).toEqual({ revision: 2, content });
  const cases = await evals.listCases(imported.suiteId, imported.revision, { caseId: "approved" });
  expect(cases.provenance).toEqual({ format: "native" });
  expect(cases.items[0]?.input).toBe("diff");
  expect(cases.items[0]?.attempts[0]?.reviews?.[0]).toEqual(review);
  expect((await evals.listCoverage()).status).toBe("unknown");
  const options = { workflowId: "review", start: "2026-01-01", end: "2026-01-03" };
  const first = await evals.listCoverage(options);
  const item = first.items[0];
  if (!item?.criteria[0] || !item.criteriaNextCursor) throw Error("expected another criterion");
  await evals.listCoverage({ ...options, criteriaCursor: item.criteriaNextCursor });
  await evals.listAttempts(item.workflowId, item.criteria[0], options);
  expect(calls[4]?.url.searchParams.get("criteriaCursor")).toBe("more");
  expect(Object.fromEntries(calls[5]?.url.searchParams ?? [])).toEqual({
    workflowId: "review",
    criterionRef: "mapped-case",
    start: "2026-01-01T00:00:00.000Z",
    end: "2026-01-03T00:00:00.000Z",
  });
  await evals.setDismissal("a", true, { expectedVersion: 0, idempotencyKey: "dismiss" });
  expect(calls.at(-1)?.headers.get("if-match")).toBe('"0"');
});

it("sends only the source locator when starting from an evidence receipt", async () => {
  const source = { trajectoryId: "t1", revisionId: "r1", sourceId: "s1" };
  const receipt = { ...source, sha256: "a".repeat(64), batchId: "b1", eventCount: 1 };
  const { fetch, calls } = fakeIntelligence({
    [`POST ${endpoint}/workflows`]: () => Response.json(version),
  });
  await createLearningSdk({ ...access, fetch }).workflows.create(
    { ...definition, origin: "recording", source: receipt },
    { idempotencyKey: "from-recording" },
  );
  expect(calls[0]?.body).toEqual({ ...definition, origin: "recording", source });
});

it("blocks a Project key from filtering by a private Eval and refuses invalid bindings before joining", async () => {
  const { fetch, calls } = fakeIntelligence();
  const client = createLearningSdk({ apiKey: "project", fetch });
  expect(() => client.trajectories.list({ evalSuiteId: "restricted" })).toThrow(
    expect.objectContaining({ code: "FORBIDDEN" }),
  );
  for (const request of [
    { userId: " ada" },
    { userId: "ada " },
    { userId: "ada", userName: " " },
    { userId: "x".repeat(1025) },
  ]) {
    await expect(client.capture.createToken(request)).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  }
  expect(calls).toHaveLength(0);
});

it("counts the UTF-8 body of a single edit and preserves the larger Eval import allowance", async () => {
  const { fetch, calls } = fakeIntelligence({
    [`PUT ${workflow}/skill`]: () => Response.json({ ...version, filesDigest: null }),
    [`POST ${endpoint}/eval-suites/changes/revisions`]: () =>
      Response.json({ suiteId: "changes", revision: 2, name: "Revisions", caseCount: 1 }),
  });
  const sdk = createLearningSdk({ ...access, fetch });
  const draft = { ...version, filesDigest: null, files: { "SKILL.md": "base" } };
  const budget = 100 * 1024 - JSON.stringify({ files: { "SKILL.md": "" } }).length;
  const text = "é".repeat(Math.floor(budget / 2)) + "x".repeat(budget % 2);
  await sdk.skills.save(draft, { "SKILL.md": text }, { idempotencyKey: "one" });
  await expect(
    sdk.skills.save(draft, { "SKILL.md": `${text}x` }, { idempotencyKey: "two" }),
  ).rejects.toMatchObject({ code: "INVALID_ARGUMENT", retryable: false });
  await sdk.evals.importRevision(
    "changes",
    2,
    { filename: "cases.jsonl", content: JSON.stringify({ input: text }) },
    { idempotencyKey: "import" },
  );
  expect(calls.map((call) => call.method)).toEqual(["PUT", "POST"]);
});
