import assert from "node:assert/strict";
import { createLearningSdk, exportAtif, ingestAtif, LearningError } from "learning-sdk";
import { createCapture } from "learning-sdk/browser";

const trajectory = {
  schema_version: "ATIF-v1.8",
  agent: { name: "example", version: "1" },
  steps: [{ step_id: 1, source: "agent", message: "done" }],
};
const bundle = ingestAtif(new TextEncoder().encode(JSON.stringify(trajectory)));
assert.deepEqual(ingestAtif(exportAtif(bundle)).trajectory, bundle.trajectory);

const fetch: typeof globalThis.fetch = async (input, init) => {
  const path = new URL(String(input)).pathname;
  if (path === "/api/v2/runtime/project")
    return Response.json({ organizationId: "o", projectId: 1 });
  if (path === "/api/trajectories/join") {
    const { trajectoryId } = JSON.parse(String(init?.body));
    return Response.json({ trajectoryId, joinToken: "fixture" });
  }
  if (path === "/api/v2/runtime/agents/runtime/skill-bundle")
    return new Response(null, {
      status: 304,
      headers: {
        etag: '"bundle-1"',
        "x-copilotkit-skills-revision": "9007199254740993",
        "x-learning-release-id": "11111111-1111-4111-8111-111111111111",
      },
    });
  if (path.endsWith("/workflows/checkout/skill"))
    return Response.json({ workflowId: "checkout", files: {}, filesDigest: null, version: 0 });
  if (path.endsWith("/learning/workflows"))
    return Response.json({
      items: [{ workflowId: "checkout", version: 1, capabilities: [], acceptance: "accepted" }],
      nextCursor: null,
    });
  return Response.json({ code: "IDEMPOTENCY_KEY_CONFLICT" }, { status: 409 });
};
const learning = createLearningSdk({ apiKey: "example", fetch });
const { token, trajectoryId } = await learning.capture.createToken({ userId: "user_1" });
assert.match(trajectoryId, /^[0-9a-f-]{36}$/u);
assert.ok(token.startsWith("v1."));
const names: string[] = [];
for await (const workflow of learning.workflows.list()) names.push(workflow.workflowId);
assert.deepEqual(names, ["checkout"]);
assert.equal((await learning.skills.getDraft("checkout")).version, 0);
const download = await learning.runtime.downloadSkillBundle("runtime", {
  ifNoneMatch: '"bundle-1"',
});
assert.equal(download.status, "not-modified");
assert.equal(download.registryRevision, "9007199254740993");
await assert.rejects(
  learning.settings.update(
    { autoAcceptWorkflows: false, autoPublishSkills: false },
    { expectedVersion: 0, idempotencyKey: "manual" },
  ),
  (error) => error instanceof LearningError && error.code === "FORBIDDEN",
);
await assert.rejects(
  learning.evidence.submit({
    sourceId: "source",
    userId: "user_1",
    trajectoryId,
    batchId: "fixture",
    content: "[]",
    format: "ag-ui",
  }),
  (error) => error instanceof LearningError && error.code === "IDEMPOTENCY_CONFLICT",
);
// Node has no page to capture from without WebSocket; the capture says so and stays closed.
const capture = createCapture({ token, onError: () => {} });
assert.ok(["connecting", "closed"].includes(capture.status));
capture.end();
