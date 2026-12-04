from __future__ import annotations

import json
import math
from collections.abc import Mapping
from typing import Any, Literal, TypedDict

# Matches src/capture/event.ts. JavaScript limits count UTF-16 code units.
_MAX_NAME_UNITS = 400
_MAX_NAME_CHARACTERS = 200
_TIMESTAMP_LIMIT = 253_402_300_800_000  # 10000-01-01T00:00:00Z in Unix milliseconds


class TrajectoryEvent(TypedDict):
    type: Literal["CUSTOM"]
    name: str
    timestamp: int | float
    value: Any


def utf16_length(text: str) -> int:
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


def _reject_constant(name: str) -> Any:
    raise ValueError(name)


def parse_trajectory_event(input: object) -> TrajectoryEvent:
    """Validate a collector event and take a JSON snapshot of its payload.

    Raises TypeError for an event that the Learning capture queue would refuse.
    """
    if not isinstance(input, Mapping):
        raise TypeError("Expected a trajectory event object.")

    kind = input.get("type")
    name = input.get("name")
    timestamp = input.get("timestamp")
    if (
        kind != "CUSTOM"
        or not isinstance(name, str)
        or len(name) == 0
        or utf16_length(name) > _MAX_NAME_UNITS
        or len(name) > _MAX_NAME_CHARACTERS
        or isinstance(timestamp, bool)
        or not isinstance(timestamp, (int, float))
        or not math.isfinite(timestamp)
        or timestamp <= 0
        or timestamp >= _TIMESTAMP_LIMIT
    ):
        raise TypeError("Expected a CUSTOM event with a valid name and timestamp.")

    if "value" not in input:
        raise TypeError("The trajectory event value must be JSON-serializable.")
    try:
        text = json.dumps(input["value"], allow_nan=False)
    except (TypeError, ValueError, RecursionError):
        raise TypeError(
            "The trajectory event value must be JSON-serializable."
        ) from None

    return {
        "type": "CUSTOM",
        "name": name,
        "timestamp": timestamp,
        "value": json.loads(text, parse_constant=_reject_constant),
    }
