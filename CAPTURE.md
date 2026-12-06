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

Record confirmed product actions on the returned `capture`. When the interaction ends, await `capture.finish()` and keep its `trajectoryId`. A `sealed` result acknowledges that the gateway accepted the finish. A legacy gateway can return `stopped`. [Capture setup and finish behavior](README.md#capture-one-interaction)

Intelligence subsequently projects the closure and freezes the authorized evidence. Your host can confirm a durable revision with an authorized Project read.

```http
GET /api/v2/organizations/{org}/projects/{project}/learning-evidence/revisions?trajectoryId={trajectoryId}
```

Look in `items` for the matching `trajectoryId` and `sourceId` (`live:<trajectoryId>`). Keep the returned `revisionId`. An empty result means this reader has no visible revision yet. Keep the Project credential on your server.

To verify a stored update from a separate read, use the [server-side producer example](examples/producer-readback/README.md).
