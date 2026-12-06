import assert from "node:assert/strict";
import { LearningError, parseTrajectoryEvent } from "learning-sdk";
import { exportAtif, ingestAtif } from "learning-sdk/atif";
import { createTrajectoryCapture } from "learning-sdk/capture";
import { createTrajectoryGrantIssuer } from "learning-sdk/capture/server";
import { createEvidenceClient } from "learning-sdk/evidence/server";
import { createLearningClient, paginate } from "learning-sdk/learning/server";

const event = { type: "CUSTOM", name: "checkout.finished", timestamp: 1, value: { ok: true } };
assert.deepEqual(parseTrajectoryEvent(event), event);
const trajectory = {
  schema_version: "ATIF-v1.8",
  agent: { name: "example", version: "1" },
  steps: [{ step_id: 1, source: "agent", message: "done" }],
};
const bundle = ingestAtif(new TextEncoder().encode(JSON.stringify(trajectory)));
assert.deepEqual(ingestAtif(exportAtif(bundle)).trajectory, bundle.trajectory);
const capture = createTrajectoryCapture({ runtimeUrl: "https://app.example/api/learning" });
assert.equal(capture.emit("before.start", {}), false);
const id = crypto.randomUUID();
const issue = createTrajectoryGrantIssuer({
  apiKey: "example",
  appApiUrl: "https://intelligence.example",
  gatewayUrl: "wss://gateway.example/client",
  fetch: async () => Response.json({ trajectoryId: id, joinToken: "fixture" }),
});
assert.equal(
  (await issue({ trajectoryId: id, endUserId: "verified" })).realtime.topic,
  `trajectory:${id}`,
);
const evidence = createEvidenceClient({
  appApiUrl: "https://intelligence.example",
  organizationId: "org",
  projectId: "42",
  apiKey: "example",
  fetch: async () => Response.json({ code: "IDEMPOTENCY_KEY_CONFLICT" }, { status: 409 }),
});
await assert.rejects(
  evidence.submit({
    sourceId: "source",
    endUserId: "user",
    trajectoryId: id,
    batchId: "fixture",
    content: JSON.stringify([event]),
    format: "ag-ui",
  }),
  { status: 409, code: "IDEMPOTENCY_KEY_CONFLICT" },
);
assert.throws(() => parseTrajectoryEvent({}), LearningError);
const learning = createLearningClient({
  appApiUrl: "https://intelligence.example",
  organizationId: "org",
  projectId: "42",
  apiKey: () => "example",
  fetch: async () =>
    Response.json({ items: [{ workflowId: "checkout", name: "Checkout" }], nextCursor: null }),
});
const names: string[] = [];
for await (const workflow of paginate((page) => learning.listWorkflows(page)))
  names.push(workflow.workflowId);
assert.deepEqual(names, ["checkout"]);
