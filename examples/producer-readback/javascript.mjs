import { createEvidenceSubmitter } from "learning-sdk/evidence/server";

const reference = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,79}$/u;
const eventId = (value) => typeof value === "string" &&
  value.length >= 1 && value.length <= 512 && value.isWellFormed() && !value.includes("\0");

/** Freeze the two events already recorded by your trusted application. */
export function buildReadbackBatch({ sourceId, batchId, trajectoryId, appUserId, write, read }) {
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
  if (receipt.eventCount !== 2) throw new Error("Expected a dedicated two-event revision.");
  const { sourceId, trajectoryId, revisionId } = receipt;
  const activityReference = Buffer.from(JSON.stringify({
    sourceId, trajectoryId, revisionId, writeEventId: write.id, readEventId: read.id,
  })).toString("base64url");
  if (activityReference.length > 2048) throw new RangeError("The sealed proof reference exceeds 2048 characters.");
  return { receipt, activityReference };
}
