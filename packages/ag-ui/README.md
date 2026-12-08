# @learning-sdk/ag-ui

Send an external agent's conversation to CopilotKit Learning while your application serves its normal AG-UI stream. Use this package on the server that accepts the turn. It supports AG-UI TypeScript agents and servers that produce decoded events as an async iterable.

```sh
npm install @learning-sdk/ag-ui @learning-sdk/server @ag-ui/client
```

## Set up the source

Create one capture per Project and source. Keep the Project key on the server.

```ts
import { createLearningSdk } from "@learning-sdk/server";
import { createAgUiCapture } from "@learning-sdk/ag-ui";

const learning = createLearningSdk({ apiKey: process.env.LEARNING_API_KEY! });
const capture = createAgUiCapture({
  learning,
  sourceId: "support-chat",
  policy: {
    tools: { changeSeat: { arguments: ["seat"], result: ["seat", "error"] } },
  },
  onError: ({ code, droppedBatches }) => metrics.count(code, droppedBatches || 1),
  onReceipt: ({ revisionId }) => metrics.lastSeal(revisionId),
});
```

Grant the integration access once during setup. The Project must have Learning enabled on an Intelligence installation with the evidence upload API.

```ts
await learning.sources.setAccess("support-chat", {
  authority: "contributor",
  access: "granted",
});
```

## Capture a turn

Check sharing consent and thread access in your existing request handler. Use the authenticated account ID and the IDs of newly accepted user messages or frontend tool results. The AG-UI request can carry the full prior conversation. An empty ID list captures an agent-only continuation. When the input contains more than 4,096 messages or more than 4,096 historical tool calls, the adapter records run lifecycle and a gap. This prevents historical content outside the inspection limit from reappearing as new output. If your Project shares a source across customer tenants, supply a Project-unique user ID for subject erasure. An optional `tenantId` further scopes conversation IDs.

```ts
// Inside the application's authorized request handler, on a request-local agent:
if (turn.shareWithLearning) {
  agent.use(
    capture.middleware({
      userId: turn.userId,
      threadId: turn.threadId,
      inputMessageIds: turn.acceptedMessageIds,
    }),
  );
}
await agent.runAgent({ runId: turn.runId });
```

A CopilotKit runtime can install the middleware in its request-scoped agent factory. Register it once on the agent that runs the turn. AG-UI invokes middleware through `runAgent()`. For an agent that is already captured through Intelligence's own thread system, use a single capture path to avoid duplicate evidence.

For an async-iterable server such as TanStack AI, observe the producer before encoding its chunks for HTTP. Supply the accepted AG-UI messages with their original IDs. Authorize the thread and check consent before wrapping the stream.

```ts
const events = chat({ adapter, messages, threadId, runId });
const stream = capture.observe({
  events,
  input: { messages, threadId, runId },
  threadId,
  userId: session.userId,
  inputMessageIds: acceptedMessageIds,
});
for await (const chunk of stream) yield chunk;
```

The wrapper forwards the original events, errors and cancellation. Both adapters associate runs in one authorized external thread with a stable Learning evidence trajectory. To inspect a seal, pass the receipt to `learning.evidence.listEvents(receipt)`. A receipt confirms ingestion. The Learning worker analyzes the revision asynchronously.

The worker can split a large upload into several analysis windows. If a window starts after a message or tool call began, the worker can miss the message role or tool name. The sealed revision retains those references for inspection.

## Choose the evidence

The default includes accepted user text, assistant text, tool identities and run lifecycle. The adapter assembles each message before redaction so credentials split across deltas can be recognized. A message over 8,192 UTF-16 code units is omitted and recorded as a gap. Private instructions, reasoning, raw state, media and forwarded properties are excluded. For tools and named custom events, allowlist top-level scalar fields. Apply application-specific redaction before delivery with `policy.redact`.

```ts
const policy = {
  tools: { changeSeat: { arguments: ["seat"], result: ["seat", "error"] } },
  customEvents: { "booking.saved": ["status"] },
  redact(value: string | number | boolean | null) {
    return typeof value === "string" ? maskCustomerData(value) : value;
  },
};
```

Returning `undefined` omits a value. Avoid including user data in event names and identifiers. An assistant's success message describes what the agent said. Supply an allowed tool result or product event when you need evidence of what the application did.

## Delivery and erasure

Normally a run produces one batch. The default 30-second checkpoint sends buffered records from long runs. The adapter also splits files at the evidence API's size and record limits. Set `checkpointIntervalMs: 0` for size and run boundaries only. The in-memory queue is best effort and defaults to 32 batches or 8 MiB including active writes. Tune these with `maxPendingBatches` and `maxPendingBytes`. Retryable writes use the same batch identity and bytes. Diagnostics contain a code and counts, and omissions can appear in the revision's gaps.

Call `await capture.flush()` after the producer ends when you need to await queued work. This also applies during shutdown. On a serverless host, register the producer-completion and drain promise with the request-lifetime API or use a durable outbox. Monitor `onError` and `onReceipt` for delivery outcomes. A flush completes after the queued attempts settle.

To survive process termination after handoff, supply an `EvidenceOutbox` under `outbox`, backed by your durable queue. Bind it to this Project and source. Its `append` stores an immutable redacted batch. Its `drain` leases a finite snapshot in FIFO order per trajectory and passes each record to the supplied delivery function. Delete an acknowledged or permanently discarded record. On a retry decision, retain it and stop that trajectory's lane. Leases must prevent concurrent processes from submitting later records first. After a restart, call `capture.flush()` to resume the backlog. Size and retain the host store according to your deployment's policy.

When a user withdraws sharing, stop admitting new turns for them. `await capture.purge(userId)` revokes previously issued middleware and iterators, discards active collection and purges local or outbox work for that subject. Call `await learning.users.erase(userId)` for evidence already sent to Intelligence. Coordinate purges across your producer processes. After a denial, the capture stops submitting that trajectory for its lifetime. At 1,024 denied trajectories (or the configured batch capacity if larger) it stops all delivery. After access is explicitly restored, construct a new capture instance. If a durable purge rejects, retry the purge before enabling new capture for the subject.

## Verify the integration

From the SDK checkout, run `pnpm test` for the AG-UI client and TanStack AI integration tests. To exercise the evidence API and worker, use Docker and a built Intelligence checkout. The script creates a temporary database and object store, migrates the database and runs a two-turn seat-change conversation with a deterministic model.

```sh
pnpm build
scripts/verify-ag-ui.sh /path/to/built/Intelligence
```

The fixture checks the rejected seat, the later approval and the confirmed seat across three sealed revisions. It resolves the Insight's citations to the stored events, exercises upload replay after a lost response, and checks access revocation and erasure. See the [design and verification notes](https://github.com/CopilotKit/learning-sdk/blob/main/docs/plans/external-agent-thread-capture-design.md) for the server version and reader behavior.
