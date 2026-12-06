# Include an existing agent run in a browser capture

Pass the run’s actual `threadId` and `runId` to `capture.emit("thread.linked", …)`. Take both IDs from the same AG-UI `RUN_STARTED` event, or from the host that started that run for the signed-in user. If the run began before the first captured product event, the Thread ID alone leaves that run’s events out of the frozen Learning revision.

For example, an agent can start an expense review before the user opens the approval screen. After the user opens the screen, start the capture and link the ongoing run.

```ts
import { createTrajectoryCapture } from "learning-sdk/capture";

export async function startApprovalCapture(run: { threadId: string; runId: string }) {
  const capture = createTrajectoryCapture({ runtimeUrl: "/api/learning" });
  await capture.start();
  const linkQueued = capture.emit("thread.linked", {
    threadId: run.threadId,
    runId: run.runId,
  });
  return { capture, linkQueued };
}
```

`emit` creates a `CUSTOM` event named `thread.linked` with both IDs in `value`. It returns `true` when the browser queues the event. Emit each additional run’s pair if the screen uses several runs. The server checks that the Thread belongs to the same Project and app user and shares an active Learning container with the capture. When a client sends only the Thread ID, the server can include eligible linked runs created between the first and last product events.

Record confirmed product actions on the returned `capture`. When the interaction ends, await `capture.finish()` and keep its `trajectoryId`. A `sealed` result acknowledges that the gateway accepted the finish. If the gateway reports `TRAJECTORY_CLOSED`, the capture ends with that error and keeps its ID: start a new capture for the next interaction. [Capture setup and finish behavior](README.md#capture-one-interaction)

Intelligence subsequently projects the closure and freezes the authorized evidence. Your host can confirm a durable revision with the evidence client and an authorized Project key. Keep the Project credential on your server.

```ts
import type { EvidenceClient } from "learning-sdk/evidence/server";

export async function findRevision(evidence: EvidenceClient, trajectoryId: string) {
  const { items } = await evidence.listRevisions({ trajectoryId });
  // The capture's source is `live:<trajectoryId>`. An empty result means this reader has no
  // visible revision yet.
  return items.find((item) => item.sourceId === `live:${trajectoryId}`)?.revisionId;
}
```

Keep the returned `revisionId`. To read the sealed events, pass it to `evidence.readEvents`.
