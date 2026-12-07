# Error codes

Every failure the SDK raises is one `LearningError` in Node and one `LearningError` in Python. Switch on `code`. The message holds the code and, for a local check, a short fixed detail. It never holds a response body, a key or a token.

| Field | Meaning |
| --- | --- |
| `code` | One value from the table below. |
| `status` | The HTTP status of the reply. For a failure found before any request, or by the grant issuer, the status your own route should return. Absent for capture failures. |
| `retryable` | `true` when the same request, with the same batch ID and bytes, may succeed later. |
| `serverCode` (`server_code` in Python) | The server's own plain uppercase error code, such as `SOURCE_REVOKED`, when it sent one. |

Python raises the codes marked "Python" in the last column. The capture client exists only in the browser package.

## Input and configuration

| `code` | Retryable | Meaning | Python |
| --- | --- | --- | --- |
| `INVALID_CONFIG` | no | A client was built with an unsafe URL, an invalid organization or Project ID, a bad credential, or a bad timeout. | yes |
| `INVALID_REQUEST` | no | The SDK refused the arguments before sending: a missing field, content over 1 MiB, a batch ID or `idempotencyKey` that is not 1 to 128 visible ASCII characters, or a metrics `start` or `end` that is not a time. A host route also passes on Intelligence's own `INVALID_REQUEST` for a grant. | yes |
| `INVALID_EVENT` | no | `parseTrajectoryEvent` or `emit` refused an event, including an object value with a `seq` key. | no |
| `INVALID_ATIF` | no | The ATIF codec refused a document, bundle or archive. | no |
| `CREDENTIAL_UNAVAILABLE` | no | The token provider threw or returned an empty or malformed token. No request was sent. | yes |

## Transport

| `code` | Retryable | Meaning | Python |
| --- | --- | --- | --- |
| `ABORTED` | no | Your `AbortSignal` stopped the call, or the capture was closed. If the request was already sent, the server may have acted on it. | no |
| `TIMEOUT` | yes | No reply within `timeoutMs`, or the capture join took longer than 10 seconds. The server may have acted on the request. | yes |
| `CONNECTION_FAILED` | yes | No reply arrived. The network failed. The server may have acted on the request. | yes |
| `CONNECTION_LOST` | yes | The capture socket dropped, or the gateway lost its capture lease. | no |

## Replies the SDK cannot accept

| `code` | Retryable | Meaning | Python |
| --- | --- | --- | --- |
| `INVALID_RESPONSE` | no | A success reply was not the expected shape, or was empty. Reads retry as `retryable` when the body was cut off. | yes |
| `INVALID_RECEIPT` | no | A complete reply did not match the batch, source, trajectory or SHA-256 digest of the submitted bytes. | yes |
| `INVALID_GRANT` | no | A capture grant did not match the request, or the gateway URL was not acceptable. | yes |
| `RESPONSE_TOO_LARGE` | no | A reply was over the read limit. | yes |
| `RECEIPT_UNCONFIRMED` | yes | The server reported success, but its receipt was empty or cut off. The batch is probably stored. Retry to get the receipt. | yes |

## The server's decision

| `code` | Retryable | Meaning | Python |
| --- | --- | --- | --- |
| `REQUEST_REFUSED` | from the server | The server refused the request. `status` is its HTTP status and `serverCode` its error code. Without the server's own flag, only 408, 429 and 5xx replies are retryable. A Project key gets `403` today from subject erasure and from the Learning output reads ([server gaps](SERVER-CONTRACT.md)). | yes |
| `IDEMPOTENCY_KEY_CONFLICT` | no | The server accepted this batch ID (or this erasure `idempotencyKey`) earlier with different content or metadata. | yes |
| `TRAJECTORY_NOT_SEALED` | from the server (yes) | An ATIF export asked for a Trajectory that is still open, or one whose seal is not stored yet. `status` is 409. Wait for the capture to finish, then read again. | yes |
| `TRAJECTORY_ATIF_TOO_LARGE` | no | The ATIF export would be over 32 runs or 8 MiB. `status` is 413. Read the Trajectory's events instead. | yes |

## Capture grants

Returned by the grant issuer on your server, and passed through by your route to the browser.

| `code` | Retryable | Meaning | Python |
| --- | --- | --- | --- |
| `GRANT_REFUSED` | from the status | The host's grant route refused with a status or code the browser does not know. | no |
| `IDENTITY_REQUIRED` | no | The host has no signed-in user for this request. Your route sends it. | no |
| `VALIDATION_ERROR` | no | The grant request failed validation: a missing trajectory ID or user ID, or a field the server refused. | yes |
| `LEARNING_CONTAINER_NOT_FOUND` | no | A Learning container ID in the request does not exist. | no |
| `INTELLIGENCE_RUNTIME_REQUIRED` | no | The host's runtime is not connected to Intelligence. | no |
| `INTERNAL_SERVER_ERROR` | yes | The host route failed. | no |
| `RATE_LIMIT_EXCEEDED` | yes | Too many grant requests. | yes |
| `TRAJECTORY_APP_USER_CONFLICT` | no | The Trajectory belongs to a different user. | yes |

## Capture client

| `code` | Retryable | Meaning | Python |
| --- | --- | --- | --- |
| `CAPTURE_NOT_STARTED` | no | `finish()` was called before `start()` joined. Nothing was captured. | no |
| `CAPTURE_STOPPED` | no | The page left, or the capture ended earlier, so it takes no more calls. | no |
| `PERSISTENCE_UNKNOWN` | no | A sent batch has no acknowledgement, or a reconnect did not come back in time. The batch may be stored, and the capture did not seal. | no |
| `SEAL_UNCONFIRMED` | no | `finish()` was sent but no acknowledgement arrived, or the Trajectory closed after a lost reply. It probably sealed. | no |
| `CHANNEL_CLOSED` | no | The socket was closed while a request waited. | no |
| `CHANNEL_REFUSED` | no | The gateway refused with a reason this SDK does not know. | no |
| `REQUEST_IN_FLIGHT` | no | The channel already has an unanswered request. | no |

## Gateway and grant refusals with a reason

The capture client reports the gateway's `reason` in upper case. `TRAJECTORY_CLOSED` is how a capture learns that its ID can take no more events: the SDK never rotates to a new ID, so start a new capture.

| `code` | Retryable | Meaning | Python |
| --- | --- | --- | --- |
| `TRAJECTORY_CLOSED` | no | The Trajectory is sealed or expired. | yes |
| `TRAJECTORY_IN_USE` | no | Another connection owns the ID. `finish()` retries this for 90 seconds. | no |
| `TRAJECTORY_NOT_FOUND` | no | The gateway does not know the Trajectory. | no |
| `TRAJECTORY_MISMATCH` | no | The batch names another Trajectory. | no |
| `TRAJECTORY_OVER_SHARE` | yes | The Trajectory is over its fair share of the gateway. | no |
| `TRAJECTORY_OUTBOX_FULL` | yes | The gateway cannot take more events for now. | no |
| `TRAJECTORIES_NOT_ENABLED` | no | Capture is not enabled for the organization. | yes |
| `TRAJECTORIES_UNAVAILABLE` | no | Capture is unavailable on this installation. | no |
| `ENTITLEMENT_UNAVAILABLE` | yes | The entitlement check could not run. | yes |
| `MARKETPLACE_LICENSE_REQUIRED` | no | The installation needs a license for capture. | yes |
| `AUTHORITY_UNAVAILABLE` | yes | The gateway could not reach its authority. | no |
| `API_KEY_AUTHORITY_UNAVAILABLE` | yes | The gateway could not check the Project key. | no |
| `API_KEY_AUTHORITY_DENIED` | no | The Project key was refused. | no |
| `STORAGE_UNAVAILABLE` | yes | The gateway could not store the batch. It may have. | no |
| `SESSION_EXPIRED` | yes | The join token expired. A reconnect gets a fresh grant. | no |
| `UNAUTHORIZED` | no | The join token was refused. | no |
| `TOKEN_NOT_TRAJECTORY_SCOPED` | no | The join token is for another Trajectory. | no |
| `SCOPE_MISMATCH` | no | The batch is outside the grant's scope. | no |
| `INVALID_BATCH` | no | The gateway refused the batch shape. | no |
| `BATCH_TOO_MANY_EVENTS` | no | A batch had more than 50 events. | no |
| `BATCH_TOO_LARGE` | no | A batch was over 64 KiB. | no |
| `UNSUPPORTED_EVENT` | no | The event type is not accepted. | no |
