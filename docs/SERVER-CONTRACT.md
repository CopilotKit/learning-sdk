# Server contract

The SDK follows the Learning operations in `api-design/openapi.yaml` on Intelligence branch `ship/c-d` (commit `15fdbc569`), which is v2-conformant. This page lists what the SDK relies on, by `operationId`, and what the server does not yet provide. Every request is built in `src/evidence/server.ts`, `src/learning/server.ts` and `src/capture/server.ts` in Node, and in `_evidence.py`, `_learning.py` and `_grant.py` in Python. All of them send through the shared request core, `src/api.ts` and `_http.py`.

## What the SDK sends and reads

| Area | Contract | Operations |
| --- | --- | --- |
| Paths | `/api/v2/organizations/{org}/projects/{project}/learning/…`. Evidence is `learning/evidence/…`. Trajectory reads are at `…/trajectories`. | all |
| Bodies | Bare JSON. There is no `{data}` envelope. Lists are `{ items, nextCursor }`, and the SDK does not unwrap an envelope. | all |
| Paging | `cursor` and `limit` (1 to 100). `nextCursor` is `null` on the last page, and an empty page is not the end. `offset`, `afterRange`, `rangeLimit` and `beforeVersion` are gone. | all lists |
| Page arrays | A few lists name the array differently: the manifest `ranges`, workflow evidence `citations`, the Project Graph `entries` and Trajectory events `records`. The SDK returns each as `items` with `nextCursor`, so one `paginate` walks any list. | `readEvidenceRevision`, `readWorkflowEvidence`, `readProjectGraph`, `listTrajectoryEvents` |
| Time windows | `start` (inclusive) and `end` (exclusive), RFC 3339 UTC. | `readMetrics` |
| End user | `endUserId` in the batch body, in `DELETE …/learning/evidence/subjects/{endUserId}` and in the grant body. | `submitEvidenceBatch`, `eraseEvidenceSubject`, `issueTrajectoryGrant` |
| Batch identity | The required `Idempotency-Key` header, which the SDK sets from `batchId`. The body has no `batchId`. The receipt echoes it, and the SDK checks it. `201` with `Location` on create, `200` on replay (the SDK accepts both and ignores `Location`). `409` `IDEMPOTENCY_KEY_CONFLICT` for the same key with other bytes. `409` `IDEMPOTENCY_IN_PROGRESS` (retryable) while the first request runs. | `submitEvidenceBatch` |
| Erasure | Requires an `Idempotency-Key`: a random UUID unless the caller passes its own for a retry. `204`. | `eraseEvidenceSubject` |
| Source access | `PUT` takes no `Idempotency-Key` or `If-Match`, by reviewed exception. `204`. | `setSourceAccess` |
| Manifest | `ranges` array and a top-level `nextCursor`. Not a nested page. | `readEvidenceRevision` |
| Source health | No `otel` field. | `listSources`, `readSourceHealth` |
| `If-Match` | No SDK call is a conditional write, so none sends it. | none |
| Errors | RFC 9457 Problem with `code` and `retryable` at the top. `serverCode` is kept only when it is a plain uppercase code. `409` plus `IDEMPOTENCY_KEY_CONFLICT` is `IDEMPOTENCY_KEY_CONFLICT`. Everything else refused is `REQUEST_REFUSED`, with `retryable` from the server, or from the status (408, 429 and 5xx) when it sends none. | all |
| Field limits | The server owns them. The SDK checks only what protects the digest and the URL: non-empty strings, a batch ID and an `idempotencyKey` that are safe as a header (1 to 128 visible ASCII), content of at most 1 MiB of well-formed UTF-8, and a body of at most 3 MiB. | `submitEvidenceBatch` |
| Reply caps | A reply over 1 MiB (4 MiB for the graph, 16 MiB for events and Skill files) is `RESPONSE_TOO_LARGE`. These are the SDK's caps. | all reads |
| Formats | `ag-ui`, `atif`, `claude-code`, `codex` and `otlp`. The server no longer lists `recording-interpretation`. | `submitEvidenceBatch` |

## Credentials

Federated access tokens carry the actions `learning-workflows:read|create|update`, `learning-skills:read|review`, `learning-evals:read|create`, `learning-graph:read`, `learning-destinations:read|update` and `learning-evidence:read|create|update|delete`. Trajectory reads need `trajectories:read`. The token provider (`apiKey: () => string`) sends whatever it returns as `Authorization: Bearer`, so a user token, a CLI product credential or a federated token all work. A Project key is `runtimeApiKey` in the spec.

| Reads | Project key | User session, CLI credential, federated token |
| --- | --- | --- |
| Evidence reads, submit, source access (`learning-evidence:*`) | yes | yes |
| Erase a subject (`learning-evidence:delete`) | yes, only a subject that every holding source (all Project-key sources of this Project) holds. Otherwise `403`. | yes |
| Workflows, Insights, Skills, Project Graph (`learning-workflows:read`, `learning-skills:read`, `learning-graph:read`) | yes, never a Recording | yes |
| Trajectories (`trajectories:read`) | yes | yes |
| Trajectory capture grant | yes (only a Project key) | no |

The SDK has no Recording reads and never requests a recordings route.

## ATIF export

`getProjectTrajectory` with `format=atif` returns `{ bundles }`, one ATIF v1.8 document per run, each with a `receipt` and an empty `media`. Node's `readTrajectoryAtif` and Python's `read_trajectory_atif` call it. The SDK reads up to 9 MiB, over the server's 8 MiB cap, and accepts at most 32 bundles.

| Status | `code` | SDK error | Meaning |
| --- | --- | --- | --- |
| `409` | `TRAJECTORY_NOT_SEALED` | `TRAJECTORY_NOT_SEALED` (retryable) | The Trajectory is still open, or it is closed and its seal is not stored yet. |
| `413` | `TRAJECTORY_ATIF_TOO_LARGE` | `TRAJECTORY_ATIF_TOO_LARGE` | The export would be over 32 runs or 8 MiB. |
| `404` | `TRAJECTORY_NOT_FOUND` | `REQUEST_REFUSED` | Another Project, or the caller cannot read it. |

A closed capture that links no agent run exports `{ "bundles": [] }`. A capture links a run with `thread.linked`, and the server projects that event after it arrives. Sealing before the link lands loses the run: the revision gets the gap `linked_evidence_unavailable`.

## Project Insights

`GET …/learning/insights` pages every current Insight of the Project that a readable assessment backs, ordered by `insightId`, 50 per page by default and 100 at most. `listProjectInsights` returns one page and `iterateProjectInsights` walks them. `nextCursor` is null on the last page. A cursor is bound to the organization, Project, caller, `workflowId` filter and `limit`: a cursor sent with a different filter or limit is `VALIDATION_ERROR` (400), so the iterator keeps both fixed. An unknown query parameter is also a 400. A caller without `learning-workflows:read` (a viewer, for example) gets 403 (`ORG_ACCESS_DENIED`); a Project key may read the list. The license denial is `MARKETPLACE_LICENSE_REQUIRED` (503). Both surface as `REQUEST_REFUSED` with `serverCode` set.

## Event paging

`listTrajectoryEvents` sends a `nextCursor` on every page, including the last history page and every `since` page (so a poll can resume). `hasMore` says whether the history window has more. The SDK returns `nextCursor: null` for a history page with `hasMore: false`, so a walk ends, and `iterateTrajectoryEvents` walks history pinned to the first page's `throughCursor`.

## Server gaps

Checked against `ship/c-d` (`15fdbc569`). Every gap that the first reconciliation listed (Project-key reads, Project-key erase, ATIF export, `trajectories:read` for federated tokens, the join conflict codes and the stale descriptions) is closed in the contract and was exercised against a local App API. What is left:

1. **Not covered by the SDK.** Skills are read per Workflow (`readSkillDraft`, `readSkillCheckpoint`). There is no project-wide Skills list. Workflow and Skill writes, Evals, Agent releases, graph builds, change subscriptions, recording intakes and `readInsightToolChoice` have operations, but the SDK reads or calls none of them. `readInsightToolChoice` (`GET …/learning/insights/{insightId}/tool-choice`) is the read half of a review the PM writes with `PUT` and `If-Match`. It is closed to a Project key (`runtimeApiKey` is not in its security list) and returns reviewer state, not Learning output, so it stays out of a read-only client that has no write to pair it with.
2. **`eraseEvidenceSubject` answers a refused Project key with `ORG_ACCESS_DENIED`.** The contract documents the case as a plain `403`. The SDK treats it as `REQUEST_REFUSED` with `serverCode` set to what the server sent, so no change is needed. A server that moves the code needs no SDK change either.
