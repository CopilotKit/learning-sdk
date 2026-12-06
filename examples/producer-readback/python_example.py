"""Example server integration with the installed learning-sdk package."""

from base64 import urlsafe_b64encode
from datetime import datetime, timedelta, timezone
import json
import re

from learning_sdk import EvidenceSubmitter


REFERENCE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._/-]{0,79}")
UTC_TIME = re.compile(r"(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d+))?Z", re.ASCII)
EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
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


def instant_ms(value):
    """Milliseconds of a real UTC time with seconds and a Z suffix, as Intelligence compares them."""
    match = UTC_TIME.fullmatch(value) if isinstance(value, str) else None
    if match is None:
        return None
    try:
        moment = datetime(*map(int, match.groups()[:6]), tzinfo=timezone.utc)
    except ValueError:  # For example February 30 or 24:00.
        return None
    fraction = (match[7] or "")[:3].ljust(3, "0")
    return (moment - EPOCH) // timedelta(milliseconds=1) + int(fraction)


def build_readback_batch(
    *, source_id, batch_id, trajectory_id, app_user_id, write, read,
):
    """Freeze the two events already recorded by your trusted application."""
    written_at = instant_ms(write["recordedAt"])
    read_at = instant_ms(read["recordedAt"])
    # Intelligence never resolves a pair with another time format or a read before the write.
    # Check both before the seal, which cannot be undone.
    if written_at is None or read_at is None or read_at < written_at:
        raise ValueError(
            "Record both times in UTC ISO 8601 with a Z suffix, the read at or after the write."
        )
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
    # Only the seal reports the Trajectory's cumulative count, so this check must follow it.
    if receipt["eventCount"] != 2:
        raise ValueError(
            f"Already sealed in a revision with {receipt['eventCount']} events, not a dedicated"
            " pair. Do not resend this proof with a new batch ID."
        )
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
