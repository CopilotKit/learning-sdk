# learning-sdk

The Python entry point for CopilotKit Learning. Use it in a Python web server to connect your product to a self-hosted or managed Learning deployment: issue capture grants, submit and read evidence, manage source access and consent, and erase an end user.

The package has no dependencies. It needs Python 3.10 or later.

```sh
pip install learning-sdk
```

Every failure is one `LearningError` with a typed `code`. Its message is the code, never a response body, a key or a token. See [Error codes](../docs/ERROR-CODES.md). The calls block for up to `timeout` seconds (15 by default). In an async framework, call them with `asyncio.to_thread`. `KeyboardInterrupt` and `asyncio.CancelledError` pass through unchanged. Cancelling a task that awaits `asyncio.to_thread(...)` does not stop the worker thread, so a request can still reach the server. To find out, repeat the same batch.

## Issue a capture grant

The browser capture asks your server for a grant before it records a trajectory. Mount an authenticated `POST /api/learning/trajectory/{trajectory_id}/connect` route. Resolve the user from your own session. Keep the Project API key in the server process.

```python
from learning_sdk import LearningError, TrajectoryGrantIssuer

issuer = TrajectoryGrantIssuer(
    app_api_url=settings.intelligence_url,
    gateway_url=settings.realtime_socket_url,  # for example wss://gateway.example/client
    api_key=settings.project_api_key,
)

def connect(trajectory_id: str, user_id: str | None):
    if user_id is None:
        return {"code": "IDENTITY_REQUIRED"}, 401
    try:
        return issuer.issue(trajectory_id=trajectory_id, end_user_id=user_id), 200
    except LearningError as error:
        return {"code": error.code}, error.status or 500
```

Send the grant with `Cache-Control: no-store`. Return the error status and code without change, so that the browser can tell a closed trajectory from an ownership conflict. The server checks the trajectory ID and the user's fields, and answers `VALIDATION_ERROR` when one is wrong.

## Submit, read and erase evidence

`EvidenceClient` covers a Project's evidence. The organization and Project IDs are required, because the REST paths name them.

```python
from learning_sdk import EvidenceClient

evidence = EvidenceClient(
    app_api_url=settings.intelligence_url,
    organization_id=settings.organization_id,
    project_id=settings.project_id,
    api_key=settings.project_api_key,
)
```

`api_key` is a Project key, or a function that returns the current token, so a signed-in session or a federated token can refresh. The function runs on every request.

**Submit.** Select a Project-authorized source and a verified end user. Redact sensitive data in the file first. The content limit is 1 MiB of UTF-8 text. The batch ID is also sent as the `Idempotency-Key`.

```python
receipt = evidence.submit(
    source_id="checkout", batch_id="upload-17", trajectory_id="session-42",
    end_user_id=session.user_id, format="ag-ui",
    content='[{"type":"CUSTOM","name":"checkout.finished","value":{"ok":true}}]',
)
print(receipt["revisionId"], receipt["eventCount"], receipt["sha256"])
```

`submit` checks that the receipt matches the batch, source, trajectory and SHA-256 digest of the submitted UTF-8 bytes. Changes to a previously accepted batch raise `IDEMPOTENCY_KEY_CONFLICT`. `eventCount` counts all events in the sealed Trajectory revision. It is at least 1. A file can add up to 4,096 events. A replay returns the original revision and count.

**Authorize a source and manage consent.**

```python
evidence.set_source_access("checkout", access="granted", authority="operator")
evidence.grant_consent("checkout")     # the contributor's consent
evidence.withdraw_consent("checkout")  # applies to later evidence and derived reads
```

**Read and confirm.** Reads page with an opaque cursor. Pass `nextCursor` as `cursor` until it is `None`. An empty page is not the end.

```python
page = evidence.list_revisions(trajectory_id="session-42")
at = dict(source_id="checkout", trajectory_id="session-42", revision_id=receipt["revisionId"])
manifest = evidence.read_revision(**at)        # summary, and "items" are its ranges
events = evidence.read_events(**at, limit=50)  # sealed events, {"id", "event"}
event = evidence.read_event(**at, event_id=events["items"][0]["id"])
sources = evidence.list_sources()
health = evidence.read_source_health("checkout")
```

**Erase.** Honor a user's deletion request.

```python
evidence.erase_subject(session.user_id, idempotency_key="erase-user-9")
```

The call carries an `Idempotency-Key`. Pass your own to retry after an uncertain failure, or let the SDK send a random one. A repeat request keeps the first erasure time. A Project key can erase a subject only when every source that holds the subject belongs to a Project key of the same Project. If a Recording or a source a person owns also holds the subject, the server answers `403` (`REQUEST_REFUSED`), because erasure applies to the whole Project. Use a function that returns a user, CLI or federated token with `learning-evidence:delete` for that case.

### Handle errors and retries

`LearningError` carries `code`, `status`, `retryable` and `server_code`. Retry only when `error.retryable` is `True`. Send the same batch ID and the exact same content: the server returns the original receipt for a replay. A new batch ID can store the file twice. Wait between attempts, and stop after a few. `server_code` holds the server's own plain uppercase code, such as `SOURCE_REVOKED`.

The Python package raises these codes: `INVALID_CONFIG`, `INVALID_REQUEST`, `CREDENTIAL_UNAVAILABLE`, `TIMEOUT`, `CONNECTION_FAILED`, `INVALID_RESPONSE`, `INVALID_RECEIPT`, `INVALID_GRANT`, `RESPONSE_TOO_LARGE`, `RECEIPT_UNCONFIRMED`, `REQUEST_REFUSED`, `IDEMPOTENCY_KEY_CONFLICT` and the grant codes in the [list](../docs/ERROR-CODES.md). `learning_sdk.LEARNING_ERROR_CODES` holds them all.

There is no event validator here: the server validates events and fields.

## Read what Learning found

`LearningClient` reads a Project's Workflows, Insights, Skills, Project Graph and Trajectories. Every method is a GET. There are no Recording reads.

```python
from learning_sdk import LearningClient, paginate

learning = LearningClient(
    app_api_url=config.intelligence_url, organization_id=config.organization_id,
    project_id=config.project_id, api_key=lambda: session.get_token(),
)
for workflow in paginate(learning.list_workflows, limit=50):
    print(workflow["workflowId"], workflow["acceptance"])
insights = learning.list_insights("checkout")["items"]
for insight in learning.iterate_project_insights(limit=50):  # every Insight of the Project
    print(insight["workflowId"], insight["finding"])         # workflowId is None for unnamed work
metrics = learning.read_metrics("checkout", start="2026-01-01T00:00:00Z")
skill = learning.read_skill_draft("checkout")  # files, filesDigest
graph = learning.read_project_graph(limit=100)  # pin later pages with graph["revision"]
trajectories = learning.list_trajectories(closed=True)
events = list(learning.iterate_trajectory_events(trajectories["items"][0]["trajectoryId"]))
atif = learning.read_trajectory_atif(trajectory_id)  # ATIF v1.8, {"bundles": [...]}, one per run
```

`list_project_insights(workflow_id=None, cursor=None, limit=None)` returns one page of the Project's current Insights, ordered by `insightId`, and `iterate_project_insights(workflow_id=None, limit=None)` walks them all. An Insight about unnamed work has `workflowId` `None`; pass `workflow_id` to keep one Workflow's. The server binds a cursor to the filter and `limit`, so the iterator sends the same ones on every page.

`read_trajectory_atif` reads a closed, sealed Trajectory as ATIF (`getProjectTrajectory` with `format=atif`). The bundles are plain dicts: this package has no ATIF codec, so it checks only their shape. An open Trajectory, or one whose seal is not stored yet, raises `TRAJECTORY_NOT_SEALED` (retryable: read again after the capture finishes). An export over 32 runs or 8 MiB raises `TRAJECTORY_ATIF_TOO_LARGE`: read the events instead. A history page with `hasMore` false has a `None` `nextCursor`. The server keeps a cursor after the last page, but the SDK drops it so a walk ends. A `since` page keeps its cursor, so you can poll from it.

Lists return `{"items", "nextCursor"}`. A few lists name their array differently on the wire (`citations`, `entries`, `records`, and the manifest's `ranges`). The SDK always returns it as `items`. A Project key reads these for its own Project, so `api_key` can be the same key that submits evidence. It never reads a Recording. A user, CLI or federated token works too, through a function that returns it.
