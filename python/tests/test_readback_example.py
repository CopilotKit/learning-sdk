import base64
import hashlib
import importlib.util
import json
import unittest
from pathlib import Path

from test_grant import FakeIntelligence, json_reply


def _load_example():
    # The package check copies the example next to this file. A checkout keeps it in examples/.
    here = Path(__file__).resolve().parent
    for path in (
        here / "python_example.py",
        here.parents[1] / "examples" / "producer-readback" / "python_example.py",
    ):
        if path.exists():
            spec = importlib.util.spec_from_file_location("readback_example", path)
            assert spec and spec.loader
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            return module
    raise FileNotFoundError("python_example.py")


example = _load_example()

WRITE = {
    "id": "invoice:submit:1",
    "sequence": 7,
    "recordedAt": "2026-12-06T10:00:00.250Z",
    "priorRevision": "rev-1",
    "result": {"subject": "invoice-783", "revision": "rev-2", "receipt": "receipt-9"},
}
READ = {
    "id": "invoice:read:1",
    "sequence": 8,
    "recordedAt": "2026-12-06T10:00:01Z",
    "observedWriteId": WRITE["id"],
    "result": dict(WRITE["result"]),
}
IDS = dict(
    source_id="invoices",
    batch_id="proof-1",
    trajectory_id="proof-trajectory-1",
    app_user_id="user-1",
)


class ReadbackExampleTest(unittest.TestCase):
    def build(self, write=WRITE, read=READ):
        return example.build_readback_batch(**IDS, write=write, read=read)

    def seal(self, batch, event_count):
        receipt = {
            "sourceId": batch["source_id"],
            "batchId": batch["batch_id"],
            "trajectoryId": batch["trajectory_id"],
            "revisionId": "revision-1",
            "eventCount": event_count,
            "sha256": hashlib.sha256(batch["content"].encode()).hexdigest(),
        }
        server = FakeIntelligence(json_reply(201, receipt))
        self.addCleanup(server.close)
        config = dict(
            app_api_url=server.url,
            organization_id="org",
            project_id="42",
            api_key="test-key",
        )
        return server, config, receipt

    def test_freezes_original_times_including_a_read_at_the_writes_instant(self):
        write, read = json.loads(self.build()["content"])
        self.assertEqual(write["event"]["value"]["recordedAt"], WRITE["recordedAt"])
        self.assertEqual(read["event"]["value"]["recordedAt"], READ["recordedAt"])
        # The server compares milliseconds, so digits past them cannot reorder the pair.
        for recorded_at in ("2026-12-06T10:00:00.250Z", "2026-12-06T10:00:00.2509Z"):
            self.build(read=dict(READ, recordedAt=recorded_at))

    def test_refuses_a_time_the_server_cannot_resolve_before_anything_is_sealed(self):
        for recorded_at in (
            None,
            1_765_015_200_000,
            "2026-12-06 10:00:00Z",
            "2026-12-06T10:00Z",
            "2026-12-06T11:00:00+01:00",
            "2026-12-06T10:00:00z",
            "2026-02-30T10:00:00Z",
            "2026-12-06T24:00:00Z",
            "２０２６-12-06T10:00:00Z",
        ):
            with self.subTest(recorded_at=recorded_at):
                with self.assertRaises(ValueError):
                    self.build(write=dict(WRITE, recordedAt=recorded_at))
                with self.assertRaises(ValueError):
                    self.build(read=dict(READ, recordedAt=recorded_at))
        with self.assertRaises(ValueError):
            self.build(read=dict(READ, recordedAt="2026-12-06T10:00:00.249Z"))

    def test_returns_the_seal_and_its_five_field_reference(self):
        batch = self.build()
        _, config, receipt = self.seal(batch, 2)
        result = example.publish_readback(config, batch)
        self.assertEqual(result["receipt"], receipt)
        reference = result["activityReference"]
        decoded = base64.urlsafe_b64decode(reference + "=" * (-len(reference) % 4))
        self.assertEqual(
            json.loads(decoded),
            {
                "sourceId": IDS["source_id"],
                "trajectoryId": IDS["trajectory_id"],
                "revisionId": "revision-1",
                "writeEventId": WRITE["id"],
                "readEventId": READ["id"],
            },
        )

    def test_a_revision_with_other_events_reports_that_the_batch_is_already_sealed(self):
        batch = self.build()
        server, config, _ = self.seal(batch, 3)
        with self.assertRaisesRegex(ValueError, r"(?i)already sealed.*new batch ID"):
            example.publish_readback(config, batch)
        self.assertEqual(len(server.requests), 1)
