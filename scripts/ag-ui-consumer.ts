// Typecheck and run against the packed tarballs as an external NodeNext consumer.
import assert from "node:assert/strict";
import { HttpAgent } from "@ag-ui/client";
import { createAgUiCapture } from "@learning-sdk/ag-ui";
import { createLearningSdk } from "@learning-sdk/server";

const learning = createLearningSdk({ apiKey: "example", organizationId: "org", projectId: "1" });
const capture = createAgUiCapture({ learning, sourceId: "example" });
const scope = { userId: "alice", threadId: "example", inputMessageIds: [] };
const agent = new HttpAgent({ url: "http://localhost/agent" });
assert.equal(agent.use(capture.middleware(scope)), agent);
const marker = { type: "RUN_STARTED", threadId: "other", runId: "r" };
async function* source() {
  yield marker;
}
// The scope mismatch also exercises fail-open passthrough without a network request.
const observed = capture.observe({
  ...scope,
  input: { ...marker, messages: [] },
  events: source(),
});
for await (const event of observed) assert.equal(event, marker);
await capture.flush();
