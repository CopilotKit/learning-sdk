import math
import unittest
from typing import Any

from learning_sdk import parse_trajectory_event

EVENT = {
    "type": "CUSTOM",
    "name": "reservation.changed",
    "timestamp": 1_700_000_000_000,
    "value": {"change": "seat"},
}


class ParseTrajectoryEventTest(unittest.TestCase):
    def test_returns_a_json_snapshot(self) -> None:
        source: dict[str, Any] = {**EVENT, "value": {"change": "seat"}}
        parsed = parse_trajectory_event(source)
        source["value"]["change"] = "meal"
        self.assertEqual(parsed, EVENT)

    def test_counts_name_limits_like_javascript(self) -> None:
        parse_trajectory_event({**EVENT, "name": "🧭" * 200})
        parse_trajectory_event({**EVENT, "name": "a" * 200})
        with self.assertRaises(TypeError):
            parse_trajectory_event({**EVENT, "name": "🧭" * 201})
        with self.assertRaises(TypeError):
            parse_trajectory_event({**EVENT, "name": "a" * 201})

    def test_rejects_invalid_capture_input(self) -> None:
        cases = [
            None,
            [EVENT],
            {**EVENT, "type": "TEXT_MESSAGE_CONTENT"},
            {**EVENT, "name": ""},
            {**EVENT, "name": 7},
            {**EVENT, "timestamp": math.nan},
            {**EVENT, "timestamp": math.inf},
            {**EVENT, "timestamp": 0},
            {**EVENT, "timestamp": True},
            {**EVENT, "timestamp": "1700000000000"},
            {**EVENT, "timestamp": 253_402_300_800_000},
            {key: value for key, value in EVENT.items() if key != "value"},
            {**EVENT, "value": object()},
            {**EVENT, "value": {"ratio": math.nan}},
        ]
        for case in cases:
            with self.subTest(case=case), self.assertRaises(TypeError):
                parse_trajectory_event(case)


if __name__ == "__main__":
    unittest.main()
