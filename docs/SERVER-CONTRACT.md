# Server contract

The SDK follows the Learning operations in `api-design/openapi.yaml` on Intelligence branch `ship/c-a` (commit `564ae07`), which is v2-conformant. This page lists what the SDK relies on, by `operationId`, and what the server does not yet provide. Every request is built in `src/evidence/server.ts`, `src/learning/server.ts` and `src/capture/server.ts` in Node, and in `_evidence.py`, `_learning.py` and `_grant.py` in Python. All of them send through the shared request core, `src/api.ts` and `_http.py`.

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
| Formats | The server accepts `recording-interpretation`. The SDK does not offer it. | `submitEvidenceBatch` |

## Credentials

Federated access tokens carry the actions `learning-workflows:read|create|update`, `learning-skills:read|review`, `learning-evals:read|create`, `learning-graph:read`, `learning-destinations:read|update` and `learning-evidence:read|create|update|delete`. Trajectory reads need `trajectories:read`. The token provider (`apiKey: () => string`) sends whatever it returns as `Authorization: Bearer`, so a user token, a CLI product credential or a federated token all work. A Project key is `runtimeApiKey` in the spec.

| Reads | Project key | User session, CLI credential, federated token |
| --- | --- | --- |
| Evidence reads, submit, source access (`learning-evidence:*`) | yes | yes |
| Erase a subject | no | yes |
| Workflows, Insights, Skills, Project Graph (`learning-workflows:read`, `learning-skills:read`, `learning-graph:read`) | no | yes |
| Trajectories (`trajectories:read`) | no | yes |
| Trajectory capture grant | yes (only a Project key) | no |

The SDK has no Recording reads and never requests a recordings route.

## Server gaps

These are the places where the server does not yet give the SDK what the plan [10.1.4] and [10.1.5] expect. The SDK is written for the target and fails with `REQUEST_REFUSED` (403) until the server changes.

1. **A Project key cannot read Learning output.** `listWorkflows`, `readWorkflow`, `readWorkflowAcceptance`, `listOccurrences`, `readWorkflowEvidence`, `listInsights`, `readMetrics`, `readSkillDraft`, `readSkillCheckpoint` and `readProjectGraph` list `managedSession`, `selfHostedSession`, `productCredential`, `serviceToken` and `federatedAccessToken` as security, not `runtimeApiKey`. `listProjectTrajectories`, `getProjectTrajectory` and `listTrajectoryEvents` omit `runtimeApiKey` and `serviceToken` too. [10.1.4] says a Project key reads Workflows, Insights, Skills, the Project Graph and Trajectories. Until then, `createLearningClient` needs a token provider for a user, CLI or federated token.
2. **A Project key cannot erase a subject.** `eraseEvidenceSubject` omits `runtimeApiKey`, and its description says "A project key cannot erase subjects". [10.1.5] wants the key that submitted the data to erase what it submitted. If the server adds it, it should accept `runtimeApiKey` and limit the erasure to what that Project's sources submitted, with `403` for anything else. The SDK needs no change.
3. **No ATIF export of a Trajectory.** `getProjectTrajectory` and `listTrajectoryEvents` have no `format=atif`. The SDK skipped it. Add it when the server ships it.
4. **No `trajectories:read` in the federated action list.** The plan lists the `learning-*` actions only, but the trajectory reads require `trajectories:read`. Confirm that a workload token can carry it.
5. **Join conflict and denial codes are not documented.** `issueTrajectoryGrant` points at the generic `Conflict` and `TrajectoriesDisabled` responses. The SDK maps `TRAJECTORY_CLOSED`, `TRAJECTORY_APP_USER_CONFLICT`, `TRAJECTORIES_NOT_ENABLED`, `TRAJECTORIES_ENTITLEMENT_UNAVAILABLE` and `MARKETPLACE_LICENSE_REQUIRED` from the server's error registry, which the spec does not list.
6. **Stale descriptions in the spec.** `readEvidenceRevision` still says to use `nextAfterRange` as `afterRange`, and `readEvidenceEvents` still describes a zero-based offset. The schemas are right and the SDK follows them.
7. **Not covered by the SDK.** Skills are read per Workflow (`readSkillDraft`, `readSkillCheckpoint`). There is no project-wide Skills list or Insights list in the v2 Learning operations, only the older runtime routes. Evals, release destinations and `readInsightToolChoice` have operations, but the SDK reads none of them yet.
