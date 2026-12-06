import { createEvidenceSubmitter } from "learning-sdk/evidence/server";

const reference = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,79}$/u;
const eventId = (value) => typeof value === "string" &&
  value.length >= 1 && value.length <= 512 && value.isWellFormed() && !value.includes("\0");
const utcTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u;

/** Milliseconds of a real UTC time with seconds and a `Z` suffix, as Intelligence compares them. */
function instant(value) {
  if (typeof value !== "string" || !utcTime.test(value)) return Number.NaN;
  const ms = Date.parse(value);
  // Date.parse moves February 30 or 24:00 to a later day. The round trip refuses both.
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 19) !== value.slice(0, 19))
    return Number.NaN;
  return ms;
}

/** Freeze the two events already recorded by your trusted application. */
export function buildReadbackBatch({ sourceId, batchId, trajectoryId, appUserId, write, read }) {
  const writtenAt = instant(write.recordedAt);
  const readAt = instant(read.recordedAt);
  // Intelligence never resolves a pair with another time format or a read before the write.
  // Check both before the seal, which cannot be undone.
  if (Number.isNaN(writtenAt) || Number.isNaN(readAt) || readAt < writtenAt) {
    throw new TypeError("Record both times in UTC ISO 8601 with a Z suffix, the read at or after the write.");
  }
  const { subject, revision, receipt } = write.result;
  if (
    ![subject, revision, receipt, write.priorRevision].every((value) =>
      typeof value === "string" && reference.test(value)) ||
    write.priorRevision === revision ||
    !eventId(write.id) ||
    !eventId(read.id) ||
    read.id === write.id ||
    read.observedWriteId !== write.id ||
    !Number.isSafeInteger(write.sequence) ||
    !Number.isSafeInteger(read.sequence) ||
    write.sequence < 1 ||
    read.sequence <= write.sequence ||
    read.result.subject !== subject ||
    read.result.revision !== revision ||
    read.result.receipt !== receipt
  ) {
    throw new TypeError("The fresh read does not corroborate the stored write.");
  }

  return {
    sourceId, batchId, trajectoryId, appUserId, format: "ag-ui",
    content: JSON.stringify([
      {
        id: write.id,
        event: {
          type: "CUSTOM",
          name: "learning.recording-readback.write.v1",
          value: {
            sequence: write.sequence,
            recordedAt: write.recordedAt,
            result: { subject, revision, receipt },
            priorRevision: write.priorRevision,
          },
        },
      },
      {
        id: read.id,
        event: {
          type: "CUSTOM",
          name: "learning.recording-readback.read.v1",
          value: {
            sequence: read.sequence,
            recordedAt: read.recordedAt,
            result: {
              subject: read.result.subject,
              revision: read.result.revision,
              receipt: read.result.receipt,
            },
            observedWriteId: read.observedWriteId,
          },
        },
      },
    ]),
  };
}

/** Submit the saved batch, then return the seal and its copyable locator. */
export async function publishReadback(config, frozenBatch) {
  const [write, read] = JSON.parse(frozenBatch.content);
  const submit = createEvidenceSubmitter(config);
  const receipt = await submit(frozenBatch);
  // Only the seal reports the Trajectory's cumulative count, so this check must follow it.
  if (receipt.eventCount !== 2) {
    throw new Error(
      `Already sealed in a revision with ${receipt.eventCount} events, not a dedicated pair. ` +
        "Do not resend this proof with a new batch ID.",
    );
  }
  const { sourceId, trajectoryId, revisionId } = receipt;
  const activityReference = Buffer.from(JSON.stringify({
    sourceId, trajectoryId, revisionId, writeEventId: write.id, readEventId: read.id,
  })).toString("base64url");
  if (activityReference.length > 2048) throw new RangeError("The sealed proof reference exceeds 2048 characters.");
  return { receipt, activityReference };
}
