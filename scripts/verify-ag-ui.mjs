// Run with verify-ag-ui.sh, which gives the Intelligence test stack disposable storage.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createAgUiCapture } from "@learning-sdk/ag-ui";
import { chat, toolDefinition } from "@tanstack/ai";
import { fakeText } from "@tanstack/ai/testing";
import { createLearningSdk } from "../packages/server/dist/index.js";

const root = resolve(process.argv[2]);
const fromBackend = (path) => import(pathToFileURL(resolve(root, path)).href);
const { startLearningStack } = await fromBackend("apps/app-api-e2e/src/learning-queue/stack.ts");
const { respond } = await fromBackend("apps/app-api/test-utils/learning-model-stub/model.mjs");
const { Pool } = createRequire(resolve(root, "apps/app-api/package.json"))("pg");
const { APP_TEST_DATABASE_URL, APP_TEST_REDIS_URL, APP_TEST_S3_ENDPOINT } = process.env;
for (const url of [APP_TEST_DATABASE_URL, APP_TEST_REDIS_URL, APP_TEST_S3_ENDPOINT]) {
  assert.equal(new URL(url).hostname, "127.0.0.1");
}
assert.equal(new URL(APP_TEST_DATABASE_URL).pathname, "/agui_e2e");
const probe = new Pool({ connectionString: APP_TEST_DATABASE_URL });
try {
  // Intelligence's E2E worker reconciles the whole database. Use a fresh installation.
  const { rows } = await probe.query("SELECT 1 FROM cpki.learning_org_activation LIMIT 1");
  assert.equal(rows.length, 0, "Use a fresh AG-UI fixture database.");
} finally {
  await probe.end();
}

const stack = await startLearningStack("sdk-ag-ui", { worker: { schedule: false } });
try {
  // Reuse the Engine's own fixture for its five tool protocols. Choose citations from
  // the actual read_session result and only report a seat the worker can see.
  stack.model.llmock.clearFixtures();
  const windows = [];
  const converted = [];
  stack.model.llmock.on({ predicate: () => true }, (request) => {
    const { operation, name, args } = respond(request);
    if (operation === "convert-process-graph" && name === "submit_learning_result") {
      converted.push(request.messages.findLast((m) => m.role === "tool")?.content ?? "");
      for (const goal of args.goalAttempts) {
        goal.key = "goal.change_seat";
        goal.label = "Change a seat";
      }
    }
    if (operation === "find-insight-candidates" && name === "submit_learning_result") {
      const timeline = request.messages.findLast((m) => m.role === "tool")?.content ?? "";
      windows.push(timeline);
      const citations = [...timeline.matchAll(/^\s*\[e(\d+)\]([^\n]*)/gmu)].filter(
        ([, , line]) => /(?:12A|14C)/u.test(line) && /(?:tool|setSeat)/iu.test(line),
      );
      for (const candidate of args.operations) {
        const confirmed = citations.some(([, , line]) => line.includes("confirmed"));
        candidate.statement = confirmed
          ? "The seat change to 14C was confirmed."
          : "Seat 12A was unavailable.";
        candidate.impact = "The traveler needs the outcome of the seat change.";
        candidate.skillEligible = false;
        candidate.evidenceRefs[0].eventSeqs = citations.map(([, seq]) => Number(seq));
      }
      if (!citations.length) args.operations = [];
    }
    return { toolCalls: [{ name, arguments: JSON.stringify(args) }] };
  });

  const tenant = await stack.tenant({
    workflows: [
      { id: "change-seat", name: "Change a seat", outcome: "The requested seat is confirmed" },
    ],
  });
  const writeAttempts = [];
  const config = {
    apiUrl: stack.api.baseUrl,
    wsUrl: stack.api.baseUrl.replace("http:", "ws:"),
    apiKey: tenant.headers.Authorization.slice("Bearer ".length),
  };
  const learning = createLearningSdk({
    ...config,
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      if (init.method === "POST" && new URL(url).pathname.endsWith("/batches")) {
        writeAttempts.push(new Headers(init.headers).get("idempotency-key"));
        if (writeAttempts.length === 1 && response.ok) {
          await response.arrayBuffer();
          throw new Error("Simulated loss of the first committed response");
        }
      }
      return response;
    },
  });
  const sourceId = "booking-agent";
  await learning.sources.setAccess(sourceId, { authority: "contributor", access: "granted" });
  const diagnostics = [];
  const receipts = [];
  const capture = createAgUiCapture({
    learning,
    sourceId,
    policy: {
      tools: {
        setSeat: { arguments: ["seat"], result: ["seat", "error", "status"] },
        approveSeat: { arguments: ["seat"], result: ["approval"] },
      },
    },
    onReceipt: (r) => receipts.push(r),
    onError: (error) => diagnostics.push(error),
  });
  const seatTool = toolDefinition({
    name: "setSeat",
    description: "Change a booked seat",
    inputSchema: { type: "object", properties: { seat: { type: "string" } }, required: ["seat"] },
  }).server(({ seat }) =>
    seat === "12A"
      ? { seat, error: "unavailable", privateRecord: "PRIVATE_BOOKING" }
      : { seat, status: "confirmed", privateRecord: "PRIVATE_BOOKING" },
  );
  const approval = { name: "approveSeat", id: "approve-14C", input: { seat: "14C" } };
  const approveTool = toolDefinition({
    name: approval.name,
    description: "Ask the traveler before assigning the fallback seat",
  });
  const turns = [
    { seat: "12A", user: "Move me to seat 12A.", reply: "Seat 12A is unavailable." },
    { seat: "14C", user: "Use seat 14C instead.", reply: "Your seat is now 14C." },
  ];
  const messages = [{ id: "before-consent", role: "user", content: "PRIVATE_HISTORY" }];
  for (const { seat, user, reply } of turns) {
    const input = { threadId: "synthetic-booking", runId: `run-${seat}`, messages };
    const id = `user-${seat}`;
    const acceptedIds = [id];
    if (seat === "14C") {
      messages.push({
        id: "frontend-result",
        role: "tool",
        toolCallId: approval.id,
        content: JSON.stringify({ approval: "accepted-fallback", privateId: "PRIVATE_APPROVAL" }),
      });
      acceptedIds.push("frontend-result");
    }
    messages.push({ id, role: "user", content: user });
    const adapter = fakeText();
    adapter.setResponses([
      { toolCalls: [{ name: "setSeat", input: { seat }, id: `call-${seat}` }] },
      { text: reply, ...(seat === "12A" && { toolCalls: [approval] }) },
    ]);
    const events = chat({ ...input, adapter, tools: [seatTool, approveTool] });
    let text = "";
    for await (const e of capture.observe({
      input,
      events,
      userId: tenant.endUserId,
      threadId: input.threadId,
      inputMessageIds: acceptedIds,
    })) {
      if (e.type === "TEXT_MESSAGE_CONTENT") text += e.delta;
    }
    assert.equal(text, reply);
    assert.equal(adapter.state.callCount, 2);
    messages.push({
      role: "assistant",
      id: `assistant-${seat}`,
      content: reply,
      ...(seat === "12A" && {
        toolCalls: [
          {
            id: approval.id,
            type: "function",
            function: { name: approval.name, arguments: JSON.stringify(approval.input) },
          },
        ],
      }),
    });
    await capture.flush();
  }
  assert.deepEqual(diagnostics, []);
  assert.equal(receipts.length, 2);
  assert.deepEqual(writeAttempts, [receipts[0].batchId, receipts[0].batchId, receipts[1].batchId]);
  assert.equal(receipts[0].trajectoryId, receipts[1].trajectoryId);
  const sealed = [];
  for await (const event of learning.evidence.listEvents(receipts[1])) sealed.push(event);
  const ofType = (type) => sealed.map((r) => r.event).filter((e) => e.type === type);
  const userTexts = ofType("TEXT_MESSAGE_CONTENT")
    .filter((e) => e.role === "user")
    .map((e) => e.delta);
  assert.deepEqual(
    userTexts,
    turns.map((t) => t.user),
  );
  const results = ofType("TOOL_CALL_RESULT").map((e) => [e.toolCallId, JSON.parse(e.content)]);
  assert.deepEqual(results, [
    ["call-12A", { error: "unavailable", seat: "12A" }],
    ["approve-14C", { approval: "accepted-fallback" }],
    ["call-14C", { seat: "14C", status: "confirmed" }],
  ]);
  assert.doesNotMatch(JSON.stringify(sealed), /PRIVATE_/u);

  const deadline = Date.now() + 120_000;
  let finding;
  while (Date.now() < deadline) {
    const page = await learning.insights.list();
    finding = page.items.find(
      (insight) => insight.finding.includes("14C") && insight.revisionId === receipts[1].revisionId,
    );
    if (finding) break;
    await new Promise((done) => setTimeout(done, 400));
  }
  assert.ok(finding, "A worker Insight must cite the confirmed change in the second revision.");
  const cited = [];
  for (const id of finding.sourceEventIds)
    cited.push(await learning.evidence.getEvent(finding, id));
  assert.ok(
    cited.some(({ event }) => event.type === "TOOL_CALL_RESULT" && event.toolCallId === "call-14C"),
  );
  const inspected = windows.join("\n");
  for (const turn of turns)
    assert.ok(inspected.includes(turn.user), `Missing user turn ${turn.seat} in worker input.`);
  const frontendWindowLines = inspected
    .split("\n")
    .filter((line) => line.includes("accepted-fallback"));
  console.log(
    "frontend result in Q1",
    converted
      .join("\n")
      .split("\n")
      .filter((line) => line.includes("accepted-fallback")),
  );
  console.log("frontend result in Q4", frontendWindowLines);
  assert.ok(
    frontendWindowLines.some((line) => line.includes("[tool_result approveSeat ok:")),
    "The worker must identify the accepted frontend result as a tool result.",
  );
  assert.match(inspected, /unavailable/u);
  assert.match(inspected, /confirmed/u);
  assert.doesNotMatch(inspected, /PRIVATE_/u);

  const other = await stack.tenant();
  const otherLearning = createLearningSdk({
    ...config,
    apiKey: other.headers.Authorization.slice("Bearer ".length),
  });
  await assert.rejects(otherLearning.evidence.getEvent(finding, cited[0].id), (e) =>
    [403, 404].includes(e.status),
  );

  async function shortRun(userId, runId) {
    const threadId = "synthetic-booking";
    async function* events() {
      yield { type: "RUN_STARTED", runId, threadId };
      yield { type: "RUN_FINISHED", runId, threadId };
    }
    for await (const _ of capture.observe({
      input: { runId, threadId, messages: [] },
      threadId,
      userId,
      inputMessageIds: [],
      events: events(),
    }))
      void _;
    await capture.flush();
  }
  await shortRun("other-traveler", "other-traveler-run");
  assert.equal(receipts.length, 3);
  assert.notEqual(receipts[2].trajectoryId, finding.trajectoryId);
  await capture.purge(tenant.endUserId);
  await learning.users.erase(tenant.endUserId);
  await assert.rejects(learning.evidence.getEvent(finding, cited[0].id), (e) =>
    [403, 404, 410].includes(e.status),
  );
  await shortRun(tenant.endUserId, "after-erasure");
  assert.equal(receipts.length, 3);
  assert.equal(diagnostics.at(-1)?.code, "access_denied");
  assert.ok(await learning.evidence.getRevision(receipts[2]));
  await learning.sources.setAccess(sourceId, { authority: "contributor", access: "revoked" });
  await shortRun("other-traveler", "after-revocation");
  assert.equal(receipts.length, 3);
  assert.equal(diagnostics.at(-1)?.code, "access_denied");
  console.log(
    JSON.stringify(
      {
        trajectoryId: finding.trajectoryId,
        revisions: receipts.slice(0, 2).map((r) => r.revisionId),
        events: sealed.length,
        userTexts,
        results,
        finding: finding.finding,
        citedEventIds: cited.map((r) => r.id),
        analysisWindows: windows.length,
      },
      null,
      2,
    ),
  );
} finally {
  await stack.stop();
}
