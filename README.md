# Learning SDK

Record product events in the browser, submit evidence from your application server, and exchange ATIF trajectories. JavaScript and TypeScript use the npm package `learning-sdk`. The [Python SDK](python/README.md) provides the event validator, capture grant issuer and evidence submitter for Python 3.10 and later.

## Capture one interaction

1. Mount an authenticated `POST /api/learning/trajectory/:trajectoryId/connect` route on your application server. Create the issuer once. The handler supplies the user from the verified application session and the trajectory ID from the route.

```ts
import { createTrajectoryGrantIssuer, TrajectoryGrantError } from "learning-sdk/capture/server";

const issue = createTrajectoryGrantIssuer({
  appApiUrl: config.intelligenceUrl,
  gatewayUrl: config.gatewayUrl, // e.g. wss://gateway.example/client
  apiKey: config.projectApiKey,
});

async function connect(trajectoryId: string, session: { userId: string } | null) {
  if (!session) return Response.json({ code: "IDENTITY_REQUIRED" }, { status: 401 });
  try {
    const grant = await issue({ trajectoryId, appUserId: session.userId });
    return Response.json(grant, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (!(error instanceof TrajectoryGrantError)) throw error;
    return Response.json({ code: error.code }, { status: error.status });
  }
}
```

2. Start capture in the browser. Emit an event when the product confirms the action. Await `finish()` before closing the screen when possible.

```ts
import { createTrajectoryCapture } from "learning-sdk/capture";

const capture = createTrajectoryCapture({ runtimeUrl: "/api/learning" });
await capture.start();
// After the product confirms the save:
capture.emit("reservation.changed", { change: "seat" });
const result = await capture.finish();
console.log(result.trajectoryId, result.status);
```

`sealed` means the gateway acknowledged finish. A legacy gateway without finish support reports `stopped`. A lost acknowledgement can leave persistence uncertain. The SDK tracks known drops and retries an unacknowledged batch with its original ID after reconnect. A page that closes before acknowledgement relies on the gateway reconnect timeout. To attach an existing collector, call `createEventSink()` on each `onJoined` notification and flush the collector before `finish()`.

## Validate or exchange evidence

```ts
import { parseTrajectoryEvent } from "learning-sdk";
import { exportAtif, ingestAtif } from "learning-sdk/atif";
import { readFile, writeFile } from "node:fs/promises";

const event = parseTrajectoryEvent({
  type: "CUSTOM", name: "reservation.changed", timestamp: Date.now(), value: { change: "seat" }
});
const bundle = ingestAtif(await readFile("trajectory.json"));
await writeFile("run.zip", exportAtif(bundle));
```

The parser returns a JSON snapshot. Invalid events throw `TypeError`. ATIF accepts v1.8 JSON and ZIP files with `trajectory.json` at the root. Referenced images and audio must use paths inside the archive. The codec validates selected attachments, tracks missing evidence in the receipt, and limits input and expanded selected content to 25 MiB each. Export omits `reasoning_content` and any exact copy of it in the same step's message.

## Submit a file from your server

Choose a source the Project authorizes, resolve the app user from trusted context and remove sensitive data before submission. The API accepts up to 1 MiB of UTF-8 content per batch. Keep a stable batch ID and the exact content until the server confirms a receipt.

```ts
import { createEvidenceSubmitter } from "learning-sdk/evidence/server";

const submit = createEvidenceSubmitter({
  appApiUrl: config.intelligenceUrl, organizationId: config.organizationId,
  projectId: config.projectId, apiKey: config.projectApiKey,
});
const receipt = await submit({
  sourceId: "checkout", batchId: "upload-17", trajectoryId: "session-42",
  appUserId: verifiedSession.userId, format: "ag-ui",
  content: JSON.stringify([{ type: "CUSTOM", name: "checkout.finished", value: { ok: true } }]),
});
console.log(receipt.revisionId, receipt.eventCount, receipt.sha256);
```

Use `ag-ui`, `atif`, `claude-code`, `codex`, `otlp`, or `recording-interpretation` according to the file's contents. `atif` takes UTF-8 JSON. Use the ATIF codec separately to exchange a ZIP with attachments. `otlp` here takes a captured OTLP JSON file. For live spans, configure your OpenTelemetry exporter to send them to your installation's collector. After an uncertain upload, retry the same request. Changing the content or metadata for an accepted batch ID raises an HTTP 409 conflict. `eventCount` is the cumulative number of events in the sealed Trajectory revision. One file can add up to 4,096 events. Replaying a batch returns its original revision and count.

## SDK identification

Each HTTP request from the SDK carries an `X-Learning-SDK` header. It names the SDK, its package version and the runtime, for example `learning-sdk-js/0.1.0 (node/22.14.0)` or `learning-sdk-py/0.1.0 (python/3.12.4)`. The JavaScript runtime is `node`, `bun`, `deno` or `browser`. The header holds no user or app data.

In the browser, the grant request to your `runtimeUrl` also sends this header. If that route is on another origin and lists allowed headers for CORS, add `X-Learning-SDK` to the list. The capture WebSocket does not carry the header, because browsers cannot set WebSocket headers and the gateway defines no parameter for it.

## Migrate capture clients

Change `@copilotkit/learning-sdk/capture`, `/capture/server` and `/atif` imports to the same subpaths of `learning-sdk`. The root `parseTrajectoryEvent` import from `learning-sdk@0.0.1` remains valid. Use `learning-sdk/atif` to exchange ATIF in the new package. Desktop storage and Learning engine integrations are owned by the app and Intelligence.

## Build and test

The root event validator supports both `import` and `require`. To build the SDK and run the complete suite, use Node 20.19.6, Node 22.12 or later, pnpm 10.25.0, Python 3.10 or later and uv. From a clean checkout run:

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
bash scripts/check-packages.sh
```

The last command builds the npm tarball, Python source distribution and wheel. It installs them in temporary consumer projects and runs the package examples.
