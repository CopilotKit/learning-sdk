"""Example server integration with the installed learning-sdk package."""

from base64 import urlsafe_b64encode
import json
import re

from learning_sdk import EvidenceSubmitter


REFERENCE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._/-]{0,79}")
MAX_SAFE_INTEGER = (1 << 53) - 1


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def is_event_id(value):
    return (
        isinstance(value, str)
        and "\0" not in value
        and not any(0xD800 <= ord(char) <= 0xDFFF for char in value)
        and 2 <= len(value.encode("utf-16-le")) <= 1024
    )


def build_readback_batch(
    *, source_id, batch_id, trajectory_id, app_user_id, write, read,
):
    """Freeze the two events already recorded by your trusted application."""
    subject, revision, receipt = (
        write["result"][key] for key in ("subject", "revision", "receipt")
    )
    original_result = {"subject": subject, "revision": revision, "receipt": receipt}
    values = (*original_result.values(), write["priorRevision"])
    actual_result = {key: read["result"][key] for key in original_result}

    if (
        not all(isinstance(value, str) and REFERENCE.fullmatch(value) for value in values)
        or write["priorRevision"] == revision
        or not is_event_id(write["id"])
        or not is_event_id(read["id"])
        or read["id"] == write["id"]
        or read["observedWriteId"] != write["id"]
        or type(write["sequence"]) is not int
        or type(read["sequence"]) is not int
        or not 1 <= write["sequence"] < read["sequence"] <= MAX_SAFE_INTEGER
        or actual_result != original_result
    ):
        raise ValueError("The fresh read does not corroborate the stored write.")

    return {
        "source_id": source_id,
        "batch_id": batch_id,
        "trajectory_id": trajectory_id,
        "app_user_id": app_user_id,
        "format": "ag-ui",
        "content": encode([
            {
                "id": write["id"],
                "event": {
                    "type": "CUSTOM",
                    "name": "learning.recording-readback.write.v1",
                    "value": {
                        "sequence": write["sequence"],
                        "recordedAt": write["recordedAt"],
                        "result": original_result,
                        "priorRevision": write["priorRevision"],
                    },
                },
            },
            {
                "id": read["id"],
                "event": {
                    "type": "CUSTOM",
                    "name": "learning.recording-readback.read.v1",
                    "value": {
                        "sequence": read["sequence"],
                        "recordedAt": read["recordedAt"],
                        "result": actual_result,
                        "observedWriteId": read["observedWriteId"],
                    },
                },
            },
        ]),
    }


def publish_readback(config, frozen_batch):
    """Submit the saved batch, then return the seal and its copyable locator."""
    write, read = json.loads(frozen_batch["content"])
    receipt = EvidenceSubmitter(**config).submit(**frozen_batch)
    if receipt["eventCount"] != 2:
        raise ValueError("Expected a dedicated two-event revision.")
    locator = {
        "sourceId": receipt["sourceId"],
        "trajectoryId": receipt["trajectoryId"],
        "revisionId": receipt["revisionId"],
        "writeEventId": write["id"],
        "readEventId": read["id"],
    }
    activity_reference = urlsafe_b64encode(encode(locator).encode()).decode().rstrip("=")
    if len(activity_reference) > 2048:
        raise ValueError("The sealed proof reference exceeds 2048 characters.")
    return {"receipt": receipt, "activityReference": activity_reference}
