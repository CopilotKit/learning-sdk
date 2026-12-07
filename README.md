# Learning SDK

Record product events in the browser, submit and read evidence from your application server, honor deletion requests, and exchange ATIF trajectories. JavaScript and TypeScript use the npm package `learning-sdk`. The [Python SDK](python/README.md) covers the server side: capture grants, evidence submit and read, source access, consent and erasure.

Every failure is one `LearningError` with a typed `code`. See [Error codes](docs/ERROR-CODES.md).

## Capture one interaction

1. Mount an authenticated `POST /api/learning/trajectory/:trajectoryId/connect` route on your application server. Create the issuer once. The handler supplies the user from the verified application session and the trajectory ID from the route.

```ts
import { createTrajectoryGrantIssuer, LearningError } from "learning-sdk/capture/server";

const issue = createTrajectoryGrantIssuer({
  appApiUrl: config.intelligenceUrl,
  gatewayUrl: config.gatewayUrl, // e.g. wss://gateway.example/client
  apiKey: config.projectApiKey,
});

async function connect(trajectoryId: string, session: { userId: string } | null) {
  if (!session) return Response.json({ code: "IDENTITY_REQUIRED" }, { status: 401 });
  try {
    const grant = await issue({ trajectoryId, endUserId: session.userId });
    return Response.json(grant, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (!(error instanceof LearningError)) throw error;
    return Response.json({ code: error.code }, { status: error.status ?? 500 });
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
console.log(result.trajectoryId, result.status); // status is "sealed"
```

`finish()` is the one way to end a capture. It stops accepting events, sends what is queued and resolves when the gateway acknowledges the seal. Calling it again returns the same result. A page that closes before the acknowledgement relies on the gateway reconnect timeout: the SDK hands the queued events and the finish to the open socket on `pagehide`, without waiting for replies. The capture needs a gateway that supports finish (Intelligence v0.17.1 or later).

A lost acknowledgement can leave persistence uncertain. The SDK tracks known drops and resends an unacknowledged batch under its original batch ID after a reconnect. If it cannot confirm a sent batch, `finish()` rejects with `PERSISTENCE_UNKNOWN` instead of sealing.

`emit()` returns `true` when the browser queued the event and `false` when the capture is not accepting events. An object value that has its own `seq` key throws `INVALID_EVENT`, because the SDK owns that key. A value that is not an object is sent as `{ data: value }`. To attach an existing collector, call `createEventSink()` on each `onJoined` notification and flush the collector before `finish()`. A collector's own `seq` is replaced.

After a dropped connection, the SDK reconnects to the same Trajectory by itself. The waits between attempts grow to 1, 2, 4, 8 and then at most 10 seconds, and each wait is randomized within the upper half of that range. After seven failed attempts in a row, the capture pauses. `emit()` then returns `false`, and a waiting `start()` rejects with `PERSISTENCE_UNKNOWN` if a sent batch has no acknowledgement, or with the last connection error otherwise. Call `start()` to resume the same Trajectory with a new set of attempts. A connection that stays up for 30 seconds resets the attempt count. A pending `finish()` keeps reconnecting for 30 seconds before it rejects with `PERSISTENCE_UNKNOWN`.

The SDK never changes the Trajectory ID. When the gateway reports `TRAJECTORY_CLOSED`, the capture ends and `start()`, `emit()` and `finish()` report it. Create a new capture to record the next interaction.

## Validate or exchange evidence

```ts
import { LearningError, parseTrajectoryEvent } from "learning-sdk";
import { exportAtif, ingestAtif, parseAtifBundle } from "learning-sdk/atif";
import { readFile, writeFile } from "node:fs/promises";

const event = parseTrajectoryEvent({
  type: "CUSTOM", name: "reservation.changed", timestamp: Date.now(), value: { change: "seat" }
});
const bundle = ingestAtif(await readFile("trajectory.json"));
await writeFile("run.zip", exportAtif(bundle));
const checked = parseAtifBundle(JSON.parse(await readFile("bundle.json", "utf8")));
```

The parser returns a JSON snapshot. Invalid events throw `LearningError` with `INVALID_EVENT`, and invalid ATIF throws `INVALID_ATIF`. ATIF accepts v1.8 JSON and ZIP files with `trajectory.json` at the root. `parseAtifTrajectory` and `parseAtifBundle` validate in-memory values, and the exported types (`AtifBundle`, `AtifTrajectory`, …) are plain TypeScript. Referenced images and audio must use paths inside the archive. The codec validates selected attachments, tracks missing evidence in the receipt, and limits input and expanded selected content to 25 MiB each. Export omits `reasoning_content` and any exact copy of it in the same step's message.

## Submit, read and erase evidence from your server

`createEvidenceClient` covers a Project's evidence. The organization and Project IDs are required, because the REST paths name them.

```ts
import { createEvidenceClient } from "learning-sdk/evidence/server";

const evidence = createEvidenceClient({
  appApiUrl: config.intelligenceUrl, organizationId: config.organizationId,
  projectId: config.projectId, apiKey: config.projectApiKey,
});
```

**Submit.** Choose a source the Project authorizes, resolve the end user from trusted context and remove sensitive data before submission. The API accepts up to 1 MiB of UTF-8 content per batch. Keep a stable batch ID and the exact content until the server confirms a receipt. The batch ID is also sent as the `Idempotency-Key`.

```ts
const receipt = await evidence.submit({
  sourceId: "checkout", batchId: "upload-17", trajectoryId: "session-42",
  endUserId: verifiedSession.userId, format: "ag-ui",
  content: JSON.stringify([{ type: "CUSTOM", name: "checkout.finished", value: { ok: true } }]),
});
console.log(receipt.revisionId, receipt.eventCount, receipt.sha256);
```

Use `ag-ui`, `atif`, `claude-code`, `codex`, or `otlp` according to the file's contents. `atif` takes UTF-8 JSON. Use the ATIF codec separately to exchange a ZIP with attachments. `otlp` here takes a captured OTLP JSON file. For live spans, configure your OpenTelemetry exporter to send them to your installation's collector. Changing the content or metadata for an accepted batch ID raises `IDEMPOTENCY_KEY_CONFLICT`. `eventCount` is the cumulative number of events in the sealed Trajectory revision. It is at least 1. One file can add up to 4,096 events. Replaying a batch returns its original revision and count. The SDK checks the receipt against the batch, source, trajectory and SHA-256 digest of the submitted bytes.

**Authorize a source and manage consent.** A source must be authorized before it takes evidence. A contributor's consent and an operator's access apply independently.

```ts
await evidence.setSourceAccess("checkout", { access: "granted", authority: "operator" });
await evidence.grantConsent("checkout");    // the contributor's consent
await evidence.withdrawConsent("checkout"); // applies to later evidence and derived reads
```

**Read and confirm.** Reads page with an opaque cursor. Pass `nextCursor` as `cursor` until it is `null`. An empty page is not the end.

```ts
const { items } = await evidence.listRevisions({ trajectoryId: "session-42" });
const at = { sourceId: "checkout", trajectoryId: "session-42", revisionId: receipt.revisionId };
const manifest = await evidence.readRevision(at);         // summary, and `items` are its ranges
const page = await evidence.readEvents(at, { limit: 50 }); // sealed events, { id, event }
const one = await evidence.readEvent(at, page.items[0]?.id ?? ""); // by native event ID
const sources = await evidence.listSources();
const health = await evidence.readSourceHealth("checkout");
```

**Erase.** Honor a user's deletion request.

```ts
await evidence.eraseSubject(verifiedSession.userId, { idempotencyKey: "erase-user-9" });
```

The call carries an `Idempotency-Key`. Pass your own to retry after an uncertain failure, or let the SDK send a random one. A repeat request keeps the first erasure time. A Project key can erase a subject only when every source that holds the subject belongs to a Project key of the same Project. If a Recording or a source a person owns also holds the subject, the server answers `403` (`REQUEST_REFUSED`), because erasure applies to the whole Project. Use a user, CLI or federated token with `learning-evidence:delete` for that case.

**Credentials.** `apiKey` is a Project key, or a function that returns the current token, so a signed-in session or a federated token can refresh: `apiKey: async () => await session.getToken()`. The function runs on every request. `timeoutMs` sets the request deadline (15 seconds by default).

### Handle errors and retries

Every method throws `LearningError`. Its message is the code, plus fixed detail for a local check. It never contains the response body or the key. Retry only when `error.retryable` is `true`. Send the same batch ID and the exact same content: the server returns the original receipt for a replay. A new batch ID can store the file twice. Wait between attempts, and stop after a few. `error.serverCode` holds the server's own plain uppercase code, such as `SOURCE_REVOKED`. Each code is in the [error code list](docs/ERROR-CODES.md).

## Read what Learning found

`createLearningClient` reads a Project's Workflows, Insights, Skills, Project Graph and Trajectories. Every method is a GET. Recordings are never exposed.

```ts
import { createLearningClient, paginate } from "learning-sdk/learning/server";

const learning = createLearningClient({
  appApiUrl: config.intelligenceUrl, organizationId: config.organizationId,
  projectId: config.projectId, apiKey: async () => await session.getToken(),
});
for await (const workflow of paginate((page) => learning.listWorkflows(page), { limit: 50 }))
  console.log(workflow.workflowId, workflow.acceptance);
const { items: insights } = await learning.listInsights("checkout");
for await (const insight of learning.iterateProjectInsights({ limit: 50 }))   // every Insight of the Project,
  console.log(insight.workflowId ?? "(unnamed work)", insight.finding);       // `workflowId` null if no Workflow
const metrics = await learning.readMetrics("checkout", { start: "2026-01-01T00:00:00Z" });
const skill = await learning.readSkillDraft("checkout");           // { files, filesDigest }
const graph = await learning.readProjectGraph({ limit: 100 });      // pin later pages with graph.revision
const trajectories = await learning.listTrajectories({ closed: true });
for await (const event of learning.iterateTrajectoryEvents(trajectories.items[0].trajectoryId))
  console.log(event.position);                                     // pins `through` for you
const { bundles } = await learning.readTrajectoryAtif(trajectoryId); // ATIF v1.8, one bundle per run
```

`readTrajectoryAtif` reads a closed, sealed Trajectory as ATIF (`getProjectTrajectory` with `format=atif`) and checks each bundle with `parseAtifBundle`, so `exportAtif(bundle)` can pack it. An open Trajectory, or one whose seal is not stored yet, throws `TRAJECTORY_NOT_SEALED` (retryable: read again after the capture finishes). An export over 32 runs or 8 MiB throws `TRAJECTORY_ATIF_TOO_LARGE`: read the events instead. The history list of events ends with `hasMore: false` and a `null` `nextCursor`. The server keeps a cursor after the last page, but the SDK drops it so a walk ends. A `since` page keeps its cursor, so you can poll from it.

`listProjectInsights({ workflowId, cursor, limit })` returns one page of the Project's current Insights, ordered by `insightId`, and `iterateProjectInsights({ workflowId, limit })` walks them all. An Insight about unnamed work has `workflowId: null`; pass `workflowId` to keep one Workflow's. The server binds a cursor to the filter and `limit`, so the iterator sends the same ones on every page.

Lists return `{ items, nextCursor }`. `paginate` follows the cursor to the end and refuses a cursor that repeats. A few lists name their array differently on the wire (`citations`, `entries`, `records`, and the manifest's `ranges`). The SDK always returns it as `items`.

A Project key reads these for its own Project, so `apiKey` can be the same key that submits evidence. It never reads a Recording: Workflows a Recording founded and citations of Recording sources are left out. A user, CLI or federated token works too, through a token provider. Native Recording capture stays in Desktop.

## Module formats and Python parity

The package is ESM only. On Node 20.19.6 and 22.12 and later, `require()` loads it too. `learning-sdk` exports `parseTrajectoryEvent`, `LearningError` and the bounded JSON reader. The subpaths are `/capture`, `/capture/server`, `/atif`, `/evidence/server` and `/learning/server`.

The Python package covers the server side only: the capture grant issuer, the evidence client and the Learning reads (`LearningClient`). It has no ATIF codec, no event validator and no browser capture, and its calls block, with a `timeout` argument and no cancel signal.

## Build and test

The package needs Node 20.19.6 or a later 20.x release, or Node 22.12 or later. To build the SDK and run the complete suite, also use pnpm 10.25.0, Python 3.10 or later and uv. From a clean checkout run:

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
pnpm test:package
bash scripts/check-packages.sh
```

`pnpm test:package` also keeps the browser capture bundle under 20 KB gzipped. The last command builds the npm tarball, Python source distribution and wheel. It installs them in temporary consumer projects and runs the package examples.
