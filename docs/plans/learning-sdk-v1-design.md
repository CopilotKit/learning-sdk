# Learning SDK v1: design plan

Historical design from 2026-12-07. See the [current server contract](../SERVER-CONTRACT.md) for the Project API and public names.

This plan redesigns the Learning SDK's packages and APIs. It starts from the code in
[PR #2](https://github.com/CopilotKit/learning-sdk/pull/2). That PR wraps the Learning REST
API operation by operation and was never designed as an SDK. Nothing is published yet, so
every public name can change.

## 0. As built

The implementation follows this plan, except where Intelligence's API answered an open
question or where a plan item needed an Intelligence change that is not worth blocking on:

- **Reconnect uses a signed resume token, not reusable join tokens (replaces 11.2 and 6.4–6.5).**
  Join tokens stay one-use and 30 s. The capture token is now signed:
  `v1.<payload>.<HMAC-SHA256>` under a key derived from the Project API key, carrying an HMAC
  digest of the user ID. The browser's token function receives the previous token and sends
  it to the customer's token route, which passes it to `createToken({ userId, resume })`. The
  server SDK verifies it and joins the same Trajectory again, or starts a new one when that
  Trajectory has closed (`TRAJECTORY_CLOSED`, `NOT_FOUND`, `TRAJECTORY_APP_USER_CONFLICT`) or
  the first token is over 7 days old. Node and Python sign identical bytes.
- **`token` as a function is the recommended form.** It is called for every connection. A
  string connects once; a later reconnect reports the new code `TOKEN_EXPIRED` and closes.
- **Batching is opportunistic, not per event.** One batch is in flight at a time; events
  logged meanwhile go in the next one (at most 50 events / 48 KiB). Nothing waits for a
  timer, so the effect is still "sent as logged".
- **`seq` stays in `value` (11.5 deferred).** A value with its own `seq` key is refused with
  `INVALID_ARGUMENT`.
- **`evidence.listRevisions` filters by `threadId`, not `sourceId`**, which is what the API
  offers.
- **`skills.getCheckpoint` keeps `filesDigest`** (open question 9): the API requires it.
- **11.1 is `GET /api/v2/runtime/project`**, a new runtime route, rather than `/api/v2/me`
  (session-only). It ships as a PR stacked on Intelligence's Learning PR.
- **Python raises 16 of the 20 codes.** `INVALID_ATIF`, `ABORTED`, `TOKEN_EXPIRED` and
  `EVENTS_DROPPED` belong to the TypeScript-only ATIF codec, `AbortSignal` and browser capture.
- **Still deferred:** server-side run linking (11.3), `seq` outside `value` (11.5), and types
  generated from OpenAPI (hand-written for now, checked by tests).

## 1. Goals and non-goals

**Goals**

- A developer adds capture with a few lines of code. The server mints a token; the browser logs
  events with it. No routes to write, no lifecycle to manage.
- One server object covers everything server-side, configured with only an API key against
  managed Intelligence.
- One naming scheme, one way to page, and a short list of error codes, the same in TypeScript
  and Python.
- The browser is never trusted with identity or scope.

**Non-goals for v1**

- Wrapping every Learning operation. Writes (Workflows, Skills, reviews), Evals, Recordings,
  Agent releases and graph builds stay out.
- Making `@copilotkit/runtime` use the SDK (a follow-up, see section 12).
- A React or other framework integration.

## 2. Decisions made in review

| # | Decision |
|---|---|
| D1 | The browser cannot count on a "done" call. It sends each event as it is logged. No batching or sinks, and no required `finish()`. |
| D2 | The browser transport stays the Phoenix WebSocket gateway. Per-event HTTP would usually need a proxy to get past ad blockers, and the gateway already provides ordering, replies, heartbeats and idle close. |
| D3 | Identity is never trusted in the browser. Server code mints a token bound to a trusted user and a server-generated Trajectory ID. The browser only connects with it. |
| D4 | The browser never links runs or threads. Intelligence links agent runs to a Trajectory on its own (section 11). `thread.linked` and `CAPTURE.md` go away. |
| D5 | npm: `@learning-sdk/*` scoped packages, all public, plus the `learning-sdk` umbrella package. Its root covers everything server-side and `learning-sdk/browser` covers the browser. |
| D6 | Configuration needs only `apiKey`. `apiUrl` and `wsUrl` are optional and default to managed Intelligence, as in `CopilotKitIntelligence`. |
| D7 | The entry point is `createLearningSdk()` (TS) and `LearningSdk` (Python), after the product name, "Learning SDK". |
| D8 | Developers see only `userId`. The "end user" and "user" distinction is documented internally (section 3). |
| D9 | Method names, pagination, the merged Insights list, error codes and Python style follow this plan without further review. |

## 3. Vocabulary

### Public (customer docs, types, method names)

| Term | Meaning |
|---|---|
| `userId` | The ID of a user of the customer's app, taken from the customer's verified session. It must be the same ID the customer gives the CopilotKit runtime. |
| Trajectory | One captured stretch of a user's activity. The server mints it. |
| Capture token | An opaque string the server gives the browser. |
| Evidence | Files and events submitted for Learning. |
| Source | Where evidence comes from. It has access and consent settings. |
| Workflow, Insight, Skill, Project Graph | What Learning produces. |
| API key | A Project key. |
| Access token | A token for an Intelligence account (person, CLI or federated). Avoid calling it a "user token" in public docs. |

### Internal (put this in `docs/internal/GLOSSARY.md`)

Intelligence has two kinds of "user", and the SDK must keep them apart:

- **End user** (also *app user*, *subject*): a user of the customer's product. On the wire this
  is `endUserId` (evidence, erasure, Trajectory reads), `appUserId` (the CopilotKit runtime's
  join call) and `createdById` (thread owner). **The public `userId` always means this.** The
  SDK renames it at the boundary: `userId` in, `endUserId`/`appUserId` on the wire, and
  `endUserId`/`endUserName` in responses come back as `userId`/`userName`.
- **User** (also *account*, *member*, *reviewer*): a person signed in to Intelligence (Clerk). It
  appears as `reviewerId`, as access-token identity and in org membership. It is never called
  `userId` in the public API. Where it appears in a response, it gets a specific name
  (`reviewerId`).

## 4. Packages

```
@learning-sdk/core      LearningError, shared types, HTTP core, pagination. Runs anywhere.
@learning-sdk/server    createLearningSdk(). Node 20.19+/22.12+, Deno, Bun, edge runtimes.
@learning-sdk/browser   createCapture(). No Node imports, no zod.
@learning-sdk/atif      The ATIF v1.8 codec.

learning-sdk            Root: re-exports server + atif + core.
learning-sdk/browser    Re-exports @learning-sdk/browser.
```

- A pnpm workspace under `packages/`, with all packages on one version (changesets "fixed"
  group) and published with provenance.
- ESM only, `sideEffects: false`, as in PR #2.
- `@learning-sdk/core` is published because the other packages depend on it. Docs tell users to
  import from `learning-sdk` or the package they use.
- `@learning-sdk/server` uses Web Crypto, not `node:crypto`, so it runs on edge runtimes.
- Browser bundle budget: 8 KB gzipped target, 10 KB limit, checked in CI. PR #2 measures
  5.6 KB before this simplification.
- The root of `learning-sdk` no longer exports `parseBoundedJson`, `readBoundedBytes`,
  `readBoundedJson` or `parseTrajectoryEvent`. They become internal.
- Python: the `learning-sdk` distribution, module `learning_sdk`, server side only.

## 5. Configuration and credentials

```ts
import { createLearningSdk } from "learning-sdk";

const learning = createLearningSdk({ apiKey: process.env.LEARNING_API_KEY! });
```

```ts
type LearningSdkOptions = {
  apiUrl?: string;      // default https://api.intelligence.copilotkit.ai
  wsUrl?: string;       // default wss://realtime.intelligence.copilotkit.ai (browser socket: `${wsUrl}/client`)
  timeoutMs?: number;   // default 15_000
  fetch?: typeof fetch;
} & (
  | { apiKey: string; organizationId?: string; projectId?: string }
  | {
      accessToken: string | (() => string | Promise<string>);
      organizationId: string;   // required: an access token is not bound to one Project
      projectId: string;
    }
);
```

- **Project scope from the key.** With `apiKey`, the SDK looks up the organization and Project
  on first use, through the lookup route in section 11, and caches them. Passing them explicitly
  skips the lookup.
- **URLs move together.** If exactly one of `apiUrl` and `wsUrl` is overridden, the SDK warns,
  as `CopilotKitIntelligence` does.
- **No environment variables are read.** The key is always passed in, as in
  `CopilotKitIntelligence`.
- **`apiKey` is only a string.** PR #2 let `apiKey` be a token function. That case is now
  `accessToken`, so each name means one thing.
- **Capture tokens need a Project key.** `capture.createToken` requires `apiKey`. With an
  access token it throws `FORBIDDEN`.

## 6. Browser capture

### 6.1 Developer flow

```ts
// Server (e.g. a React Server Component, rendered dynamically, never cached)
const { token } = await learning.capture.createToken({ userId: session.user.id });
return <App learningToken={token} />;
```

```ts
// Browser
import { createCapture } from "learning-sdk/browser";

const capture = createCapture({
  token: () => fetch("/api/learning-token", { method: "POST" }).then((r) => r.text()),
  // or: token: props.learningToken  (a plain string, no rotation; see 6.4)
});
capture.log("reservation.changed", { change: "seat" });
```

### 6.2 Public API

```ts
function createCapture(options: {
  token: string | (() => Promise<string>);
  onError?: (error: LearningError) => void;
}): Capture;

interface Capture {
  /** Queues and immediately sends one event. Never throws. False if it was not accepted. */
  log(name: string, value?: unknown): boolean;
  /** Optional hint that the interaction ended. Fire and forget. Later log() calls return false. */
  end(): void;
  /** The current Trajectory, once connected. Changes after a rotation (6.4). */
  readonly trajectoryId: string | undefined;
  readonly status: "connecting" | "connected" | "reconnecting" | "closed";
}
```

Removed from PR #2: `start()`, `finish()`, `emit()`, `onJoined`, `createEventSink`,
`CollectorBatch`, `fetchCaptureGrant`, `runtimeUrl`, `transport`, `gatewayOrigin`, the paused
state and the reconnect budget.

Rules:

- **`log()` never throws** into application code. An invalid name or a value that cannot be
  serialized returns `false` and reports `INVALID_ARGUMENT` to `onError`.
- **No reserved keys.** The SDK puts its sequence number in the envelope, never in the
  customer's `value` (see 11.5), so the `seq` rule goes away.
- **The browser cannot choose a Trajectory ID** or a user. Both come from the token.

### 6.3 Transport

- **Connect at once.** The capture connects when created. It resolves the token, opens
  `wss://…/client` and joins `trajectory:<id>`.
- **One push per event.** Each `log()` sends right away as a batch of one, using the gateway's
  existing `events` push. The batch ID is derived from the sequence number, so a resend is
  deduplicated.
- **Outbox.** It holds events sent without a reply yet, plus events logged while disconnected.
  It is capped at 100 events or 256 KiB. Beyond the cap the oldest events are dropped and
  counted, the count goes out in the next push's `dropped` field (a gap the server records),
  and `onError` gets `EVENTS_DROPPED`.
- **Reconnect.** Waits of 1, 2, 4, 8 and then at most 10 s, with jitter, retried indefinitely
  while the page is open. PR #2 paused after seven attempts; that pause is gone because no app
  calls `start()` again. After reconnecting, the SDK resends the outbox in order.
- **`pagehide`.** If the socket is open, the outbox goes out without waiting for replies. The SDK
  does **not** send finish on `pagehide`, because a page restored from the back/forward cache
  continues, and the gateway's idle close ends the Trajectory anyway.
- **Ending a Trajectory.** The gateway closes it after the last socket leaves (120 s today).
  `end()` sends `finish`, only to close it sooner.

### 6.4 Token lifetime and rotation

- **A token stays valid until its Trajectory closes or the token expires** (11.2). The SDK
  reuses it on every reconnect.
- **After a close, a token function rotates the capture.** If the Trajectory closes while the
  page is open (`TRAJECTORY_CLOSED`, or the token expired), and `token` is a function, the SDK
  calls it on the next `log()`, joins the new Trajectory and continues. Events logged meanwhile
  wait in the outbox.
- **A string token closes the capture instead.** `status` becomes `"closed"`, `log()` returns
  `false`, and `onError` gets `TRAJECTORY_CLOSED`.
- **Docs recommend the function form.** A background tab whose heartbeat is throttled will lose
  its socket and its Trajectory. Coming back after a long break starts a new Trajectory, which
  is the intended unit.

### 6.5 Token format

The token is opaque to developers. Version 1 is base64url JSON:
`{ v: 1, joinToken, wsUrl, trajectoryId, expiresAt }`, built by `capture.createToken` from the
join reply and the configured `wsUrl`.

- **Self-hosters configure one place.** They set `wsUrl` once on the server, and the browser
  needs no configuration.
- **If Intelligence starts returning the realtime URL** in the join reply (11.4), the server
  fills it in from there. The token format does not change.
- **Unsigned is fine.** The token is not signed by the SDK. The credential is the
  Intelligence-issued `joinToken`. The URL comes from the customer's own server, the same trust
  level as the page's script.

## 7. Server API

### 7.1 Conventions

- **Grouping.** Methods are grouped by resource: `learning.<resource>.<verb>[Noun]()`.
- **`get` / `list`.** `get…` returns one object; `list…` returns a paged list (section 8).
  Other verbs are used only for actions: `submit`, `erase`, `createToken`, `setAccess`.
- **Options.** Every method takes an options object last, with an optional `signal`.
- **IDs.** Positional for the main resource, in options for filters.
- **Names.** Response objects use public names (`userId`, `items`), not wire names.

### 7.2 Surface

```ts
learning.capture.createToken({ userId, userName?, learningSpaceIds? })
  → { token, trajectoryId, expiresAt }

learning.evidence.submit({ sourceId, batchId, trajectoryId, userId, format, content, gaps? })
  → EvidenceReceipt
learning.evidence.listRevisions({ trajectoryId?, threadId? })     → list of EvidenceRevision
learning.evidence.getRevision(revision)                           → EvidenceRevision
learning.evidence.listRanges(revision)                            → list of EvidenceRange
learning.evidence.listEvents(revision)                            → list of EvidenceEvent
learning.evidence.getEvent(revision, eventId)                     → EvidenceEvent

learning.sources.list()                                           → list of Source
learning.sources.get(sourceId)                                    → Source
learning.sources.setAccess(sourceId, { access: "granted" | "revoked", authority: "contributor" | "operator" })

learning.users.erase(userId, { idempotencyKey? })

learning.workflows.list()                                         → list of Workflow
learning.workflows.get(workflowId)                                → Workflow
learning.workflows.listOccurrences(workflowId)                    → list of WorkflowOccurrence
learning.workflows.listCitations(workflowId)                      → list of WorkflowCitation (+ source)
learning.workflows.getMetrics(workflowId, { start?, end?, bucket? }) → WorkflowMetrics

learning.insights.list({ workflowId? })                           → list of Insight

learning.skills.get(workflowId)                                   → Skill (the current draft)
learning.skills.getCheckpoint(workflowId, version)                → SkillCheckpoint

learning.graph.list({ revision? })                                → list of GraphEntry (+ revision)

learning.trajectories.list({ closed?, search?, workflowId?, outcome?, start?, end? })
                                                                  → list of Trajectory
learning.trajectories.get(trajectoryId)                           → Trajectory
learning.trajectories.listEvents(trajectoryId, { order? })        → list of TrajectoryEvent
learning.trajectories.getAtif(trajectoryId)                       → { bundles: AtifBundle[] }
```

`revision` is any object with `{ sourceId, trajectoryId, revisionId }`, so a revision from
`listRevisions` or a receipt from `submit` can be passed directly. Nobody assembles the three
IDs by hand.

### 7.3 Changes from PR #2

| PR #2 | v1 | Why |
|---|---|---|
| `createTrajectoryGrantIssuer` (a bare function), `createEvidenceClient`, `createLearningClient` | `createLearningSdk` | One object, one configuration |
| `issue({ trajectoryId, endUserId })` | `capture.createToken({ userId })` | Server mints the ID; token includes the endpoint |
| `setSourceAccess`, `grantConsent`, `withdrawConsent` | `sources.setAccess` | One way to do it |
| `listSources`, `readSourceHealth` | `sources.list`, `sources.get` | `get`/`list` |
| `listRevisions`, `readRevision` | `evidence.listRevisions`, `evidence.getRevision` + `listRanges` | `readRevision` mixed a summary with a paged list |
| `readEvents`, `readEvent` | `evidence.listEvents`, `evidence.getEvent` | `read` meant both a list and a single object |
| `eraseSubject` | `users.erase` | Public `userId` vocabulary |
| `readWorkflowAcceptance` | removed | Its fields are already on `Workflow` |
| `readWorkflowEvidence` | `workflows.listCitations` | Name says what it returns |
| `readMetrics` | `workflows.getMetrics` | |
| `listInsights(wf)`, `listProjectInsights`, `iterateProjectInsights` | `insights.list({ workflowId? })` | Duplicates. An unknown Workflow gives an empty list, not 404 |
| `readSkillDraft`, `readSkillCheckpoint` | `skills.get`, `skills.getCheckpoint` | `filesDigest` becomes optional if the API allows it (open question 9) |
| `readProjectGraph` | `graph.list` | Paging pinned to a revision automatically |
| `listTrajectories`, `readTrajectory` | `trajectories.list`, `trajectories.get` | |
| `listTrajectoryEvents`, `iterateTrajectoryEvents` | `trajectories.listEvents` | `mode`, `through`, `throughCursor` and `hasMore` become internal |
| `readTrajectoryAtif` | `trajectories.getAtif` | |
| `paginate()` | the list result itself (section 8) | One way to page |

## 8. Pagination

Every `list…` method returns a `PageRequest<T>`:

```ts
interface Page<T> { items: T[]; nextCursor: string | null }
interface PageRequest<T> extends PromiseLike<Page<T>>, AsyncIterable<T> {}

const first = await learning.workflows.list({ limit: 50 });  // one page
for await (const w of learning.workflows.list()) { … }      // every item, every page
await learning.workflows.list({ cursor: first.nextCursor }); // manual paging
```

- **Iterating walks every page.** It skips empty pages and stops when `nextCursor` is `null`.
  It refuses a cursor that repeats (`INVALID_RESPONSE`).
- **Server pinning is handled inside the SDK:**
  - The Insights cursor is bound to the filter and `limit`. The iterator sends the same ones on
    every page.
  - Graph pages are pinned to the first page's `revision`.
  - Trajectory event history is pinned to the first page's through-cursor.
- **Different wire array names don't leak.** Lists that name their array `citations`,
  `entries`, `records` or `ranges` on the wire return `items`.
- **Extra page fields** stay on the `Page` object: `revision` on graph pages, `source` on
  citation pages.

## 9. Errors

One class, `LearningError`, with these properties:

- `code`: from the list below.
- `status`: the HTTP status, if there was a reply.
- `retryable`: true when the same call with the same `batchId`/`idempotencyKey` may succeed
  later.
- `serverCode`: the server's own uppercase code, for diagnostics.
- `requestId`: if the server sent one.
- `cause`.

Messages are readable sentences, for example `Workflow not found (404).`. They never include
response bodies, keys or tokens. The PR #2 idea of "the status your route should return" is
gone. With the server-minted token there is no host route for the SDK to shape.

| Code | When | Retryable |
|---|---|---|
| `INVALID_CONFIG` | Bad options at construction | no |
| `INVALID_ARGUMENT` | A local check of method arguments failed (including `log()`, via `onError`) | no |
| `INVALID_ATIF` | The ATIF codec refused the input | no |
| `UNAUTHORIZED` | 401, or the access-token function failed or returned an invalid token | no |
| `FORBIDDEN` | 403 | no |
| `NOT_FOUND` | 404 | no |
| `CONFLICT` | 409 not covered below | server's flag |
| `IDEMPOTENCY_CONFLICT` | Same `batchId` with different content | no |
| `NOT_ENTITLED` | License or feature not enabled (`MARKETPLACE_LICENSE_REQUIRED`, `TRAJECTORIES_NOT_ENABLED`, entitlement unavailable); `serverCode` says which | no |
| `RATE_LIMITED` | 429 | yes |
| `SERVER_ERROR` | 5xx | yes |
| `TIMEOUT` | No reply before `timeoutMs` | yes |
| `NETWORK_ERROR` | No reply at all | yes |
| `ABORTED` | The caller's signal aborted the call | no |
| `INVALID_RESPONSE` | A reply the SDK cannot use: malformed, too large, cut off. Cut-off success bodies are retryable (this replaces `RECEIPT_UNCONFIRMED`). | depends |
| `TRAJECTORY_NOT_SEALED` | `getAtif` on a Trajectory not yet sealed | yes |
| `TRAJECTORY_TOO_LARGE` | The ATIF export is over 32 runs or 8 MiB | no |
| `TRAJECTORY_CLOSED` | Browser: the Trajectory closed and could not rotate | no |
| `EVENTS_DROPPED` | Browser: the outbox overflowed and events became a gap | no |

That is 19 codes, down from 55. The gateway-specific codes from PR #2 are handled inside
capture: they either trigger a retry or map onto the codes above, with `serverCode` keeping the
original. `docs/ERROR-CODES.md` and a test that keeps it in step with `learningErrorCodes` stay.

## 10. Types and Python

### 10.1 Types from the contract

- **Generate the types.** Wire types are generated from Intelligence `api-design/openapi.yaml`
  at a pinned commit: `openapi-typescript` for TS, and dataclass generation for Python. They are
  checked in.
- **CI catches drift.** CI regenerates them and fails on a difference.
- **Public types are a thin hand-written layer** over the wire types. That layer is where the
  renames happen: `userId`, `items`, removed fields.
- **Validation stays at the boundary.** Responses are checked for the fields the SDK depends on
  and for size, as today. The generated types are what make the static types honest.

### 10.2 Python

```python
from learning_sdk import LearningSdk, AsyncLearningSdk, LearningError

learning = LearningSdk(api_key=os.environ["LEARNING_API_KEY"])
token = learning.capture.create_token(user_id=user.id).token
for workflow in learning.workflows.list():
    print(workflow.workflow_id, workflow.acceptance)
```

- **Two clients.** `LearningSdk` (sync) and `AsyncLearningSdk` (async), with the same resource
  groups and methods in snake_case.
- **`httpx`** replaces `urllib`. It is the one runtime dependency and serves both clients.
- **Typed objects.** Responses are frozen dataclasses with snake_case attributes
  (`workflow.workflow_id`, not `workflow["workflowId"]`). Literal fields use `Literal`/`StrEnum`.
- **Pages.** List methods return a `Page[T]` with `.items` and `.next_cursor`. Iterating it
  walks every page (sync and async).
- **Same errors.** `LearningError` has the same codes and attributes (`code`, `status`,
  `retryable`, `server_code`, `request_id`).
- **Same configuration.** Python takes the same options as TS: `api_key` or `access_token`;
  `api_url`, `ws_url` and `timeout` are optional.
- **Server side only.** No browser capture. The ATIF codec is deferred (section 12).

## 11. What Intelligence must provide

| # | Requirement | Today | Needed for |
|---|---|---|---|
| 11.1 | A route that returns the organization and Project for a Project key, for example `GET /api/v2/me` answering for Project keys | Auth works them out, but no route returns them (`/api/entitlements/runtime` does not) | `apiKey`-only configuration |
| 11.2 | Join tokens reusable for reconnects until the Trajectory closes or the token expires, with `expiresAt` in the join reply | Single use | Reconnect without returning to the server |
| 11.3 | Link agent runs to a Trajectory on the server: same Project, same end user, and the run **active during** the Trajectory window (not just created in it). Overlap is allowed: one run may belong to two Trajectories. Keep accepting `thread.linked` for older clients. | Needs `thread.linked` from the client for runs that began earlier | D4 |
| 11.4 | Optional: return the realtime client URL in the join reply | The SDK uses the configured or default `wsUrl` | Less configuration for self-hosters |
| 11.5 | The event sequence number outside the customer `value` in the `events` push | `seq` lives in `value` | No reserved keys |
| 11.6 | Confirm that idle close (last socket gone) seals a revision the same way `finish` does | Believed true (120 s) | D1 |
| 11.7 | Confirm the end-user IDs match: `endUserId` for evidence and Trajectories, `appUserId` from the CopilotKit runtime, and thread `createdById` | Different names on the wire | 11.3 and the public `userId` |

11.1 and 11.2 block the plan. 11.3 blocks dropping `thread.linked` from the docs. The rest can
follow.

## 12. Deferred and out of scope

- **Writes and other operations:** Workflow and Skill writes, reviews, Evals, Agent releases,
  graph builds, Recording intake, insight tool-choice, change subscriptions.
- **Live polling of Trajectory events** (the `since` mode). `listEvents` covers history only.
- **ATIF codec for Python.**
- **`@copilotkit/runtime` adopting `@learning-sdk/server`** for joining Trajectories. The
  runtime has its own join flow and `getTrajectoryLearningContainerIds`. That duplication is
  recorded as a follow-up.
- **A React provider or hook** for capture.
- **Live OTLP export.** Customers configure their OpenTelemetry exporter.

## 13. What happens to PR #2

**Recommendation:** don't merge PR #2 as is. Build v1 on a new branch from `main` and copy over
what holds up:

- The HTTP core (`src/api.ts`): bounded reads, no redirects, deadline handling, credential
  checks.
- The bounded JSON reader, and the endpoint check (`server-endpoint.ts`).
- The ATIF codec and its tests.
- The Phoenix transport (`src/capture/transport.ts`) for v2 framing, heartbeat and join.
- The test fakes: the loopback server with dropped connections, 5xx, timeouts and cut-off
  bodies; `fake-socket.ts`; `fake_intelligence.py`.
- `docs/SERVER-CONTRACT.md`, updated for the new names.

**Release notes stay accurate either way.** Intelligence and Desktop pin an archive built from
`af49543`, so nothing downstream breaks. Repinning happens after v1 (check the `atif` imports in
Intelligence `apps/app-api/src/trajectories/atif.ts` and the Desktop ATIF modules).

## 14. Implementation order

1. **Workspace.** `packages/{core,server,browser,atif,learning-sdk}`, changesets, CI jobs
   (lint, typecheck, test, package test, bundle size, Python).
2. **Core.** `LearningError` and codes, the HTTP core with Web Crypto, `PageRequest`.
3. **Server.** `createLearningSdk`, configuration and key lookup (behind 11.1, with explicit IDs
   as a fallback until it lands), every resource group in 7.2, generated wire types.
4. **Browser.** `createCapture` per section 6, the token format, rotation, outbox, size budget.
   Tests against `fake-socket` for reconnect, outbox overflow, rotation and `pagehide`.
5. **ATIF.** Moved to `@learning-sdk/atif` unchanged except for names.
6. **Python.** `LearningSdk`/`AsyncLearningSdk`, dataclasses, `httpx`, the same tests against
   `fake_intelligence.py`.
7. **Docs.** A quickstart (server token, then browser capture), one README per package,
   `ERROR-CODES.md`, `SERVER-CONTRACT.md`, the internal glossary.
8. **Contract run.** Node and Python against a local Intelligence stack that includes 11.1 and
   11.2.

## 15. Open questions

1. **Learning Space vs. Learning Container.** Which is the public name for the IDs passed to
   `createToken`? The plan uses `learningSpaceIds`. The OpenAPI document mostly says
   "container", and the CopilotKit runtime docs say "Learning Spaces".
2. **Multi-page apps.** Every full page load mints a new token and therefore a new Trajectory.
   Is that acceptable for v1? Single-page apps keep one capture across navigation when it is
   created in the root layout. A later option: `createToken({ userId, trajectoryId })` so a
   server can continue a Trajectory it saved in the user's session.
3. **Outbox cap.** 100 events / 256 KiB is a guess. Check it against the gateway's batch and
   outbox limits (`TRAJECTORY_OUTBOX_FULL`).
4. **Token `expiresAt`.** What lifetime should Intelligence give a capture token when the
   Trajectory stays active (11.2)?
5. **`users.erase` with a Project key.** It still fails with `FORBIDDEN` when a Recording or a
   person-owned source holds the user. Should the docs steer customers to an access token for
   erasure?
6. **Package name on PyPI.** Is `learning-sdk` available and owned by us?
7. **License.** PR #2 ships MIT from a private repo. Confirm before publishing.
8. **Fold the evidence API into "sources"?** Is `evidence` the right public word, or should
   submit and reads sit under `sources`? The plan keeps `evidence` as the product term.
9. **`skills.getCheckpoint`.** Does the API require `filesDigest`? If so, should the SDK verify
   the digest itself and drop the parameter?
