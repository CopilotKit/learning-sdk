# Learning server contract

The TypeScript and Python clients target the Project Learning API. Use the server build that includes Project releases, Workflow graphs and criteria-based Eval drill-down.

## Choose the right credential

Keep both credentials on your server. Use exactly one per client. In self-hosted installations set both `apiUrl` and `wsUrl` (`api_url` and `ws_url`). They point to separate services. Omit `/client` from the WebSocket base.

- **Project key** — pass `apiKey`. The SDK looks up the Project once via `GET /api/v2/runtime/project` for scoped routes, unless you supply both IDs. A failed lookup can be retried. Only a Project key can mint browser capture tokens or register a setup outcome.
- **Account** — pass `accessToken`, `organizationId` and `projectId`. A token provider can refresh the credential. The server checks the actor, action, Project, entitlement and source grants at request time.

The API root for Project operations is `/api/v2/organizations/{org}/projects/{project}`. Runtime and join routes have their own roots. Method names below use TypeScript spelling. The [Python reference](../python/README.md) lists the sync and async methods. See [verification](validation/project-learning.md) for the contract checks and local service results.

| Resource | Available with a Project key | Additional account operations |
| --- | --- | --- |
| `capture` | `createToken`, `createSetupOutcome` | None |
| `sources`, `evidence`, `users` | List and manage source access, submit evidence, inspect revisions and events, erase authorized subjects | Account actions depend on permissions |
| `trajectories` | `list`, `get`, `listEvents`, `getAtif` | `getSetupEvent` |
| `workflows` | `list`, `get`, `getAcceptance`, `listAttempts`, `listCitations`, `getMetrics` | `getGraph`, `create`, `save`, `setAcceptance`, `merge`, `withdraw` |
| `graph` and `insights` | `list` | The same reads |
| `attempts` | — | `getCorrection`, `correct` |
| `recordings` | — | `list`, `get`, `downloadFrame`, `downloadNarration`, `downloadEvents`, `withdraw` |
| `operations` | — | `list`, `get`, `retryGeneration` |
| `inbox` | — | `list`, `getCounts`, `get`, `getReadState`, `setReadState` |
| `evals` | — | `listSuites`, `listCases`, `importRevision`, `listCoverage`, `listAttempts`, `getInsights`, `setDismissal` |
| `skills` | `getDraft`, `getCheckpoint` | `listDrafts`, `save`, `listChanges`, `getChange`, `recover` |
| `settings` | — | `get`, `update` |
| `releases` | — | `list`, `head`, `get`, `preview`, `publish`, `rollback`, `downloadPlugin` |
| `destinations` | — | `getConfig`, `get`, `listHistory`, `follow`, `pin`, `revoke`, `downloadBundle` |
| `runtime` | `downloadSkillBundle` | Requires a runtime credential scoped to the destination |

## Capture and evidence

1. Your authenticated handler supplies the app user from its verified session. The SDK sends the app user and a generated Trajectory ID to `POST /api/trajectories/join` with the Project key. Intelligence scopes capture to that Project. Once your organization enables Learning, Intelligence can use captures that close during the active period. Withdrawing source access or erasing the app user’s data blocks that evidence.
2. Return the signed capture token to the browser with `Cache-Control: no-store`. The embedded gateway credential is single use and valid for 30 seconds. On reconnect the server SDK verifies the signature under the Project key and checks that the app user and optional setup test match. A changed binding, a closed Trajectory or a resume token seven days old starts a new Trajectory.
3. For a Desktop setup test, restrict `setupTestId` to the tester's session. Pass the current capture token and safe fields from the saved action to `createSetupOutcome`. It registers the outcome at `POST /api/trajectories/setup-events`. Log its exact `eventName` and `value` in the browser. `getSetupEvent` returns `null` until the proof matches a stored event. Remove the test ID after setup.
4. Submit redacted `ag-ui`, `atif`, `claude-code`, `codex` or `otlp` files up to 1 MiB. Source, batch and Trajectory IDs start with an ASCII letter or digit and may contain letters, digits, dots, underscores, colons and hyphens, up to 128 characters. The receipt must match the IDs and SHA-256. Reuse the exact content and batch ID after a lost reply.
5. Pass a receipt directly to `evidence.getRevision`. With `includeMetadata: true`, ATIF agent metadata can be available. Missing metadata can be `null`. A source grant is reversible. Subject erasure and Recording or Workflow withdrawal are destructive. A Project key can erase a subject only within its authority.

For eligible sealed Trajectories, `getAtif` returns up to 32 linked run bundles. An unsealed export can return `TRAJECTORY_NOT_SEALED`. If the result is too large, read the events instead. Browser capture uses the realtime gateway. Native Recording intake, live collaborative editing and service background jobs stay with their owning applications.

## Interpret results and continue a page

Await a list to read one page, or use `for await` to iterate all items. An empty page can still have a `nextCursor`. Keep the same filters, limit and actor on every page. The SDK rejects repeated cursors.

- For manual pagination, keep the Project Graph `revision` and pass the first event page's `throughCursor` as `through`. Automatic iteration handles both.
- A Workflow graph explains one procedure with citations, transitions and teaching. The Project Graph spans the Project. A Recording's manifest identifies its individual media parts. Download methods check the part's media type, length, validator and SHA-256 before returning bytes.
- An attempt represents a goal. Use `assessmentId` and `occurrenceId` together when reviewing it. Keep the assessment's definition version, reasons and evidence with its result. Unknown completion and correction have separate counts. A missing denominator gives a null rate. Use inclusive `start` and exclusive `end` in UTC. For daily buckets supply both bounds within 366 days.
- For Eval coverage, check the page `status`. Unknown coverage is inconclusive. `nextCursor` continues Workflows. For a long criterion list, request one Workflow by ID and pass its `criteriaNextCursor` as `criteriaCursor` with the same time bounds. Pass that Workflow's ID and the returned criterion to `evals.listAttempts`. Keep the same time window for comparable counts.
- `skills.listDrafts` accepts at most 32 known markers. Keep both `version` and `durableSeq`. Null files mean the supplied marker matched.

## Write safely

Use one `idempotencyKey` for each deliberate change. Retry an interrupted request with the original body, precondition and key. Review conflicts before sending a new decision. [Error codes](ERROR-CODES.md) describe retry behavior.

- Use the reviewed resource's `expectedVersion` for conditional changes. The client quotes it in `If-Match`. For a correction use `reviewVersion` or the current correction's version. For the inbox use the exact quoted `etag` as `ifMatch`.
- When saving a Workflow include all remaining capabilities. Keep each `capabilityRef` through renames. An empty list removes all capabilities. Pass the unmodified draft and a map of file edits to `skills.save(draft, edits, { idempotencyKey })`. The SDK sends the full result with the reviewed version. Omitted paths stay unchanged. This API has no operation for deleting an arbitrary file. Inspect a change before calling `recover` with `undo` for that edit or `restore` for its resulting version.
- The SDK checks the UTF-8 size of the serialized request before writing. Ordinary Project writes, including the entire Skill draft, have a 100 KiB JSON limit. Eval imports allow a 32 MiB request with an uploaded file up to 25 MiB. An oversized request raises `INVALID_ARGUMENT` locally. The SDK never splits one reviewed change into partial writes.
- Automatic acceptance and publication apply to new suggestions and completions. Enabling them does not approve the existing queue. A release can still lose access to withdrawn evidence.
- Preview a publication or rollback, review its entries, then supply the same operation, `expectedRegistryRevision` and `reviewedManifestDigest`. Keep registry revisions as decimal strings. Publication selects completed revisions. Rollback creates a new release and preserves unpublished work.
- Read `destinations.getConfig` before a change. Use its version, including zero on first configuration. For a runtime destination set `targetKind: "runtime"`. Follow uses the current head ID. Pin uses a specific release ID. A revoked pin is unavailable until explicitly changed. With temporary grant loss the same pin can resume after access returns.
- Fetch released Skills with `runtime.downloadSkillBundle(destinationId)`. Use `destinations.downloadBundle` for an authorized account download and `releases.downloadPlugin` for a Claude or OpenAI ZIP. Keep ETags opaque. A conditional request still checks access. Cache only within the same identity, Project and target. Reuse the previous bytes only after `not-modified`. The SDK never extracts files or falls back to cached content on errors.

Downloads refuse redirects and have bounded responses. ZIPs, Recording frames and narration are capped at 32 MiB each. Recording event files are capped at 1 MiB. Treat downloaded evidence as sensitive.
