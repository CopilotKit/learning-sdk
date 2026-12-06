# Verify a stored update with a separate read

Use this contract when your application can attest to an update and a later read of
its committed result. A producer-owned Project source supplies the proof. The
ordinary SDK evidence submitter sends the two events in one sealed batch.

The server needs the Learning evidence routes and the readback resolution that
[CopilotKit/Intelligence#2715](https://github.com/CopilotKit/Intelligence/pull/2715)
adds. No released Intelligence version includes them yet. Until one does, use an
installation built from that change.

A proof can support review of a Recording. Keep unrelated capture and file uploads
on their ordinary paths. Use the update proof only where the source records a real
prior revision, committed revision and receipt.

## 1. Record the two events in your application

- After a successful commit, save the write event and its original event ID. Record
  the prior revision and the revision and receipt the commit actually returned.
  If the application uses its durable revision as the receipt, use the exact
  stored reference only when a later read can identify the committing event.
- Read the persisted result through a separate application request. Save its own
  event ID and the exact write event ID the read observed. Use the returned record's
  subject, revision and receipt.
- Keep sequence numbers and timestamps from your application journal. Use a
  source-assigned subject that uniquely identifies the updated record in the
  enrolled source, such as `inventory/bin-18` or `invoice-783`. The evidence
  `appUserId` comes from the trusted application context and controls evidence
  attribution. The subject identifies the business record.

Create these facts on your trusted server. Use the normal Project credential
that owns the approved source. Keep the credential and any original payloads
on the server. Use references that are safe to share in the evidence.

## 2. Seal the original events through the SDK

Use format `ag-ui` with an array of `{ id, event }` records. Keep each original
event ID exactly as your application issued it, including case and whitespace.
An ID must be a valid sealed
event ID of 1–512 UTF-16 code units that PostgreSQL can store as text. A source can use an opaque value such as
`invoice:submit:123`. The two event IDs must differ.

| Event parameter | Committed update | Independent read |
| --- | --- | --- |
| `event.type` | `CUSTOM` | `CUSTOM` |
| `event.name` | `learning.recording-readback.write.v1` | `learning.recording-readback.read.v1` |
| `event.value.sequence` | Positive safe integer from the source journal | A strictly later journal sequence |
| `event.value.recordedAt` | Original UTC ISO 8601 time with seconds and a `Z` suffix, such as `2026-12-06T10:00:00.250Z` | Original UTC time in the same format, at or after the write |
| `event.value.result` | Exactly `{ subject, revision, receipt }` | The same three values returned by the independent read |
| Additional `event.value` field | `priorRevision`, different from `result.revision` | `observedWriteId`, equal to the write record's original `id` |

The subject, revision, receipt and prior revision use 1–80 ASCII characters.
Start with a letter or digit. The remaining characters can also include
`.`, `_`, `/` or `-`. Keep the write before the read in the same pinned revision.
Use one protocol version for the pair.

The examples build a dedicated two-event Trajectory. Supply both journal entries
from your real application handlers. Persist the batch ID and exact content before
sending. When the SDK reports a retryable error, submit the saved batch again with
the same batch ID ([which errors are retryable](../../README.md#handle-errors-and-retries)).
Both examples use a `learning-sdk` build that provides the evidence submitter,
first packaged in version 0.1.0.
[Node example](javascript.mjs) · [Python example](python_example.py)

Before sealing, the examples refuse a pair that Intelligence could never resolve:
a time in another format, an impossible date such as February 30, or a read
recorded before the write. Intelligence compares the two times to the
millisecond.

Only the seal reports how many events the Trajectory holds, so the examples check
for exactly two events after the seal. If that check fails, the batch is already
sealed: the Trajectory ID was not dedicated to this proof. Do not resend the proof
with a new batch ID, because that seals the two events again. Resending the saved
batch with its original batch ID returns the same receipt.

## 3. Return the reference with the successful seal

Once the SDK returns the seal, return the copyable `activityReference` to the
authorized reviewer. It contains the original source, Trajectory and revision IDs
from the receipt, plus both event IDs. Encode the five fields below as UTF-8 JSON
with unpadded base64url.

```json
{
  "sourceId": "<sourceId from seal>",
  "trajectoryId": "<trajectoryId from seal>",
  "revisionId": "<revisionId from seal>",
  "writeEventId": "<original write event ID>",
  "readEventId": "<original read event ID>"
}
```

The encoded reference can contain up to 2,048 characters. If the complete
reference exceeds that bound, keep the ordinary seal and withhold the proof
reference. Keep the original IDs in the evidence.

Label the value **Learning proof reference** in the producer's receipt. In
Learning, paste it into the readback review for the original Recording and
inspect the separate write and read before affirming. Share through the
normal consent flow.

The reference identifies sealed events. Intelligence checks enrollment, current
grants, the exact event bytes, and the relationship when it resolves the proof.
A copy of the reference grants no access. Retry with the original seal, event IDs
and batch bytes.
