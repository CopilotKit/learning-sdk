# Server contract

The SDK follows the Learning and Trajectory operations in Intelligence's `api-design/openapi.yaml` (the Learning branch, `feat/scaled-learning-main`). This page lists what the SDK relies on and what Intelligence must still provide. Requests are built in `packages/server/src/*.ts` and `python/src/learning_sdk/_ops.py`, and sent by one request core in each language: `packages/core/src/http.ts` and `python/src/learning_sdk/_http.py`.

## Requests and replies

| Area | Contract |
| --- | --- |
| Paths | `/api/v2/organizations/{org}/projects/{project}/…`. Evidence is under `learning/evidence/…`, Learning output under `learning/…`, Trajectories under `trajectories`. |
| Project lookup | With only a Project API key, the SDK calls `GET /api/v2/runtime/project` once for `{ organizationId, projectId }`, and again after a failure. Passing both IDs skips it. |
| Bodies | Bare JSON. Lists are `{ items, nextCursor }`, except the manifest (`ranges`), Workflow evidence (`citations`, plus `source`), the Project Graph (`entries`, plus `revision`) and Trajectory events (`records`, plus `hasMore` and `throughCursor`). The SDK returns all of them as a `Page` with `items`. |
| Paging | `cursor` and `limit`. `nextCursor` is `null` on the last page. A repeated cursor is `INVALID_RESPONSE`. |
| Pinning | Insights send the same `workflowId` and `limit` on every page (the server binds a cursor to them). The Project Graph sends the first page's `revision` on every later page. Trajectory events send the first page's `throughCursor` as `through`, and end a walk at `hasMore: false`. |
| Time windows | `start` (inclusive) and `end` (exclusive), RFC 3339 UTC. |
| End user | `userId` is sent as `endUserId` (batches, erasure, join) and read back from `endUserId` and `endUserName`. See the [glossary](internal/GLOSSARY.md). |
| Batch identity | The `Idempotency-Key` header, set from `batchId`. The receipt must echo the batch, source, Trajectory and SHA-256 of the content; otherwise `INVALID_RESPONSE`. `409 IDEMPOTENCY_KEY_CONFLICT` is `IDEMPOTENCY_CONFLICT`. |
| Erasure | `DELETE …/learning/evidence/subjects/{endUserId}` with an `Idempotency-Key`: a random UUID unless the caller passes its own. |
| Source access | `PUT …/learning/evidence/sources/{id}` with `{ access, authority }`. |
| Errors | RFC 9457 problems with `code` and `retryable`, at the top or under `error`. `serverCode` is kept only when it is a plain uppercase code. The mapping is in [Error codes](ERROR-CODES.md). |
| Reply caps | 1 MiB by default; 4 MiB for the graph; 9 MiB for ATIF; 16 MiB for events and Skill files. Over the cap is `INVALID_RESPONSE`. |
| Redirects | Refused (`INVALID_RESPONSE`). |
| Formats | `ag-ui`, `atif`, `claude-code`, `codex` and `otlp`. |

## Capture

The server SDK mints capture tokens; the browser connects with them. The browser never chooses a Trajectory or a user.

1. `capture.createToken({ userId })` generates a UUID v4 and calls `POST /api/trajectories/join` with `{ trajectoryId, endUserId, appUserName?, learningContainerIds? }` and the Project API key. Intelligence answers `{ joinToken, trajectoryId }`. The join token is valid once, for 30 seconds.
2. The SDK returns `v1.<payload>.<signature>`. The payload is `{ joinToken, socketUrl, trajectoryId, user, issuedAt, expiresAt }`, base64url JSON; `socketUrl` is `${wsUrl}/client`; `user` is a digest of the user ID. The signature is HMAC-SHA256 under a key derived from the Project API key. Node and Python sign the same bytes (a shared test vector checks this).
3. The browser opens `${socketUrl}/websocket?join_token=…&vsn=2.0.0`, joins `trajectory:{id}`, and pushes `events` batches (at most 50 events and 48 KiB of SDK-measured JSON, each event at most 12 KiB, under the gateway's 64 KiB and 16 KiB) with a `seq` in each value, plus `finish` from `end()`.
4. **Reconnect.** Join tokens are one-use, so every connection needs a new one. The browser calls its token function with the previous token. The server passes it as `resume`. If the signature and the user digest match, and the first token is less than 7 days old, the SDK joins the same Trajectory again. If that join answers `TRAJECTORY_CLOSED`, `NOT_FOUND` or `CONFLICT`/`TRAJECTORY_APP_USER_CONFLICT`, it starts a new Trajectory. Any other token is ignored and a new Trajectory starts.

## Credentials

| Call | Project API key | Access token |
| --- | --- | --- |
| `capture.createToken` | yes | no (`FORBIDDEN`, raised locally) |
| Evidence submit and reads, source access | yes | yes |
| `users.erase` | yes, if every source holding the user is a Project-key source of this Project; otherwise `403` | yes |
| Workflows, Insights, Skills, Project Graph, Trajectories | yes | yes, with the matching `learning-*:read` or `trajectories:read` action |

## ATIF export

`GET …/trajectories/{id}?format=atif` returns `{ bundles }`, one ATIF v1.8 bundle per run. TypeScript validates each with the ATIF codec; Python checks the shape. At most 32 bundles.

| Status | `code` | SDK code |
| --- | --- | --- |
| `409` | `TRAJECTORY_NOT_SEALED` | `TRAJECTORY_NOT_SEALED` (retryable) |
| `413` | `TRAJECTORY_ATIF_TOO_LARGE` | `TRAJECTORY_TOO_LARGE` |
| `404` | `TRAJECTORY_NOT_FOUND` | `NOT_FOUND` |

## What Intelligence must still provide

1. **`GET /api/v2/runtime/project`** for a Project API key, answering `{ organizationId, projectId }`. Without it, pass `organizationId` and `projectId` explicitly. (Stacked on the Learning PR in Intelligence.)
2. **Linking agent runs to a Trajectory on the server**, by Project, end user and time window, so the browser never sends `thread.linked`. Until then, a Trajectory exports only runs that something else linked.
3. **The event sequence number outside the customer's `value`.** Until then, a value with its own `seq` key is refused with `INVALID_ARGUMENT`.

## Not covered

Workflow and Skill writes, reviews, Evals, Agent releases, graph builds, change subscriptions, Recording intake, `readInsightToolChoice`, and live (`since`) polling of Trajectory events.
