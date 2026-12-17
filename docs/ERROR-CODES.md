# Error codes

Every failure is one `LearningError`, in TypeScript and in Python. Switch on `code`. The message is a readable sentence, sometimes with a short fixed detail about a local check. It never holds a response body, a key or a token.

| Field | Meaning |
| --- | --- |
| `code` | One value from the table below. |
| `status` | The HTTP status of the reply, when there was one. |
| `retryable` | `true` when the same call, with the same batch ID or idempotency key, may succeed later. |
| `serverCode` (`server_code` in Python) | Intelligence's own plain uppercase error code, such as `SOURCE_REVOKED`, when it sent one. |
| `requestId` (`request_id` in Python) | The `x-request-id` of the reply. Give it to support. |

Server calls throw. The browser capture never throws from `log()`: it passes each error to `onError` and keeps going while it can.

Python raises the codes marked `yes` in the last column. The rest belong to the ATIF codec, `AbortSignal`, AG-UI capture or the browser capture, which exist only in TypeScript.

| Code | Retryable | Meaning | Python |
| --- | --- | --- | --- |
| `INVALID_CONFIG` | no | The SDK was built with a bad credential, an unsafe URL or a bad timeout. In the browser, there is no `WebSocket`. | yes |
| `INVALID_ARGUMENT` | no | The SDK refused the arguments before sending, or Intelligence refused the request (400, 422). In the browser: an event name, a value that is not JSON, an event over 12 KiB, or a value with its own `seq` key. | yes |
| `INVALID_ATIF` | no | The ATIF codec refused a document, bundle or archive. | no |
| `UNAUTHORIZED` | no | Intelligence did not accept the credential (401), or the token function threw or returned an invalid token. | yes |
| `FORBIDDEN` | no | The credential may not do this (403). Also raised locally when `capture.createToken` is called with an access token instead of a Project API key. | yes |
| `NOT_FOUND` | no | The resource does not exist (404, 410). | yes |
| `CONFLICT` | no | The request conflicts with the current state (409, 412). `serverCode` says which conflict. | yes |
| `IDEMPOTENCY_CONFLICT` | no | The batch ID or idempotency key was already used with different content. Never retry it with the same key. | yes |
| `NOT_ENTITLED` | no | Learning or Trajectories is not enabled for the organization. | yes |
| `RATE_LIMITED` | yes | Too many requests (429). | yes |
| `SERVER_ERROR` | yes | Intelligence failed (5xx). | yes |
| `TIMEOUT` | yes | No reply before the deadline. The server may have acted on the request. | yes |
| `NETWORK_ERROR` | yes | Intelligence could not be reached. The server may have acted on the request. | yes |
| `ABORTED` | no | Your `AbortSignal` stopped the call. If the request was already sent, the server may have acted on it. | no |
| `INVALID_RESPONSE` | sometimes | Intelligence sent a reply the SDK cannot use: a redirect, a body over the size limit, a wrong shape, a repeated page cursor. A reply cut off mid-body is retryable. | yes |
| `TRAJECTORY_NOT_SEALED` | yes | The Trajectory has not been sealed yet, so its ATIF export is not ready. | yes |
| `TRAJECTORY_TOO_LARGE` | no | The Trajectory is too large to export as ATIF. | yes |
| `TRAJECTORY_CLOSED` | no | The Trajectory is closed. `capture.createToken({ resume })` starts a new one instead of raising this. | yes |
| `OUTBOX_PURGE_FAILED` | yes | The host outbox could not confirm deletion of the subject’s pending evidence. Retry the purge before admitting new capture. | no |
| `TOKEN_EXPIRED` | no | The browser capture needs a new token to reconnect, but was given a string. Pass a token function instead. | no |
| `EVENTS_DROPPED` | no | The browser capture dropped its oldest events because the connection was down too long. Reported once per outage. | no |

## Retrying

- Retry only a `retryable` error, with backoff.
- Retry `evidence.submit` with the same batch ID and the same content. The server answers a repeat with the first receipt.
- Retry `users.erase` and account writes with the same `idempotencyKey`, request body and preconditions. After a version or preview conflict, read and review the new state before deciding again.
- A failed download never authorizes a cached bundle. Only a successful `not-modified` response does.
- The browser capture retries on its own, without limit, with backoff of 1, 2, 4, 8 and then 10 seconds.
