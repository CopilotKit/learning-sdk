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

After a dropped connection, the SDK reconnects to the same Trajectory by itself. The waits between attempts grow to 1, 2, 4, 8 and then at most 10 seconds, and each wait is randomized within the upper half of that range. After seven failed attempts in a row, the capture pauses. `emit()` then returns `false`. A waiting `start()` rejects with `PERSISTENCE_UNKNOWN` if a sent batch has no acknowledgement, or with the last connection error otherwise. Call `start()` to resume the same Trajectory with a new set of attempts. The SDK resends an unacknowledged batch with its original ID. A connection that stays up for 30 seconds resets the attempt count. A pending `finish()` keeps reconnecting until its 30-second wait for the rejoin ends.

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

Use `ag-ui`, `atif`, `claude-code`, `codex`, `otlp`, or `recording-interpretation` according to the file's contents. `atif` takes UTF-8 JSON. Use the ATIF codec separately to exchange a ZIP with attachments. `otlp` here takes a captured OTLP JSON file. For live spans, configure your OpenTelemetry exporter to send them to your installation's collector. Changing the content or metadata for an accepted batch ID raises an HTTP 409 conflict. `eventCount` is the cumulative number of events in the sealed Trajectory revision. It is at least 1. One file can add up to 4,096 events. Replaying a batch returns its original revision and count.

### Handle errors and retries

`submit` throws `EvidenceSubmissionError`. Its message is the `code`. It never contains the response body or the key. Retry only when `error.retryable` is `true`. Send the same batch ID and the exact same content: the server returns the original receipt for a replay. A new batch ID can store the file twice. Wait between attempts, and stop after a few.

| `code` | `status` | `retryable` | Meaning |
| --- | --- | --- | --- |
| `CONNECTION_FAILED` | 503 | yes | No reply arrived. The network failed or the server did not answer within 15 seconds. The batch may be stored. |
| `RECEIPT_UNCONFIRMED` | 502 | yes | The server reported success, but its receipt was empty or cut off. The batch is probably stored. Retry to get the receipt. |
| `SUBMISSION_REFUSED` | from the server | from the server | The server refused the batch. `serverCode` holds its error code, such as `SOURCE_REVOKED`, when the code is plain uppercase text. `retryable` copies the server's flag. Without a flag, only 408, 429 and 5xx replies are retryable. |
| `IDEMPOTENCY_KEY_CONFLICT` | 409 | no | The server accepted this batch ID earlier with different content or metadata. |
| `INVALID_RECEIPT` | 502 | no | A complete reply did not match the batch, source, trajectory or SHA-256 digest. |
| `INVALID_BATCH` | 400 | no | The SDK refused the batch before sending it. |
| `ABORTED` | 499 | no | Your `AbortSignal` stopped the call. `cause` holds the signal's reason. If the request was already sent, the batch may be stored. To find out, submit the same batch again later. |

`createEvidenceSubmitter` throws `INVALID_SUBMISSION_CONFIG` (500) for an unsafe URL or an invalid scope.

## Upgrade from 0.0.1

`learning-sdk@0.0.1` exported only `parseTrajectoryEvent` from the package root. That import still works with `import` and `require`. The capture client, grant issuer, ATIF codec and evidence submitter are new subpaths. Desktop storage and Learning engine integrations are owned by the app and Intelligence.

## Module formats and Python parity

The package root ships ESM and CommonJS builds. The subpaths `learning-sdk/capture`, `/capture/server`, `/atif` and `/evidence/server` ship ESM only. In a CommonJS project, load them with `import()`, or with `require()` on Node 20.19.6 or 22.12 and later, which can require ES modules.

The Python package covers the server side only: the event validator, capture grant issuer and evidence submitter. It has no ATIF codec and no browser capture. Its evidence submitter takes a `timeout` argument but no cancel signal. The TypeScript submitter has a fixed 15-second timeout and accepts an `AbortSignal`.

## Build and test

The root event validator supports both `import` and `require`. The package needs Node 20.19.6 or a later 20.x release, or Node 22.12 or later. To build the SDK and run the complete suite, also use pnpm 10.25.0, Python 3.10 or later and uv. From a clean checkout run:

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
bash scripts/check-packages.sh
```

The last command builds the npm tarball, Python source distribution and wheel. It installs them in temporary consumer projects and runs the package examples.
