# learning-sdk

The Python entry point for CopilotKit Learning. Use it in a Python web server to connect your product to a self-hosted or managed Learning deployment.

The package has no dependencies. It needs Python 3.10 or later.

```sh
pip install learning-sdk
```

## Issue a capture grant

The browser capture asks your server for a grant before it records a trajectory. Mount an authenticated `POST /api/learning/trajectory/{trajectory_id}/connect` route. Resolve the user from your own session. Keep the Project API key in the server process.

```python
from learning_sdk import TrajectoryGrantError, TrajectoryGrantIssuer

issuer = TrajectoryGrantIssuer(
    app_api_url=settings.intelligence_url,
    gateway_url=settings.realtime_socket_url,  # for example wss://gateway.example/client
    api_key=settings.project_api_key,
)

def connect(trajectory_id: str, user_id: str | None):
    if user_id is None:
        return {"code": "IDENTITY_REQUIRED"}, 401
    try:
        return issuer.issue(trajectory_id=trajectory_id, app_user_id=user_id), 200
    except TrajectoryGrantError as error:
        return {"code": error.code}, error.status
```

Send the grant with `Cache-Control: no-store`. Return the error status and code without change, so that the browser can tell a closed trajectory from an ownership conflict.

`issue` blocks for up to 15 seconds. In an async framework, call it with `asyncio.to_thread`.

## Validate a collector event

```python
from learning_sdk import parse_trajectory_event

event = parse_trajectory_event(
    {"type": "CUSTOM", "name": "reservation.changed", "timestamp": 1_700_000_000_000, "value": {"change": "seat"}}
)
```

The function returns a JSON copy of the event. It raises `TypeError` for an event that Learning refuses. A value with `NaN` or infinity is refused.

## Submit an authorized evidence file

On your server, select a Project-authorized source and a verified app user. Redact sensitive data in the file before calling `submit`. The content limit is 1 MiB of UTF-8 text.

```python
from learning_sdk import EvidenceSubmitter

submitter = EvidenceSubmitter(
    app_api_url=settings.intelligence_url,
    organization_id=settings.organization_id,
    project_id=settings.project_id,
    api_key=settings.project_api_key,
)
receipt = submitter.submit(
    source_id="checkout", batch_id="upload-17", trajectory_id="session-42",
    app_user_id=session.user_id, format="ag-ui",
    content='[{"type":"CUSTOM","name":"checkout.finished","value":{"ok":true}}]',
)
print(receipt["revisionId"], receipt["eventCount"], receipt["sha256"])
```

`submit` checks that the receipt matches the batch, source, trajectory and SHA-256 digest of the submitted UTF-8 bytes. Changes to a previously accepted batch raise `EvidenceSubmissionError` with status 409. A server that uses asyncio can call `await asyncio.to_thread(submitter.submit, **batch)`.

`eventCount` counts all events in the sealed Trajectory revision. It is at least 1. A file can add up to 4,096 events. A replay returns the original revision and count.

### Handle errors and retries

`submit` raises `EvidenceSubmissionError` with `code`, `status`, `retryable` and `server_code`. Its message is the code. It never contains the response body or the key. Retry only when `error.retryable` is `True`. Send the same batch ID and the exact same content: the server returns the original receipt for a replay. A new batch ID can store the file twice. Wait between attempts, and stop after a few.

| `code` | `status` | `retryable` | Meaning |
| --- | --- | --- | --- |
| `CONNECTION_FAILED` | 503 | yes | No reply arrived. The network failed or the server did not answer within `timeout` seconds (15 by default). The batch may be stored. |
| `RECEIPT_UNCONFIRMED` | 502 | yes | The server reported success, but its receipt was empty or cut off. The batch is probably stored. Retry to get the receipt. |
| `SUBMISSION_REFUSED` | from the server | from the server | The server refused the batch. `server_code` holds its error code, such as `SOURCE_REVOKED`, when the code is plain uppercase text. `retryable` copies the server's flag. Without a flag, only 408, 429 and 5xx replies are retryable. |
| `IDEMPOTENCY_KEY_CONFLICT` | 409 | no | The server accepted this batch ID earlier with different content or metadata. |
| `INVALID_RECEIPT` | 502 | no | A complete reply did not match the batch, source, trajectory or SHA-256 digest. |
| `INVALID_BATCH` | 400 | no | The SDK refused the batch before sending it. |

The constructor raises `INVALID_SUBMISSION_CONFIG` (500) for an unsafe URL or an invalid scope.

`submit` has no cancel argument. `KeyboardInterrupt` and `asyncio.CancelledError` pass through unchanged. Cancelling a task that awaits `asyncio.to_thread(submitter.submit, ...)` does not stop the worker thread, so the request can still store the batch. To find out, submit the same batch again.
