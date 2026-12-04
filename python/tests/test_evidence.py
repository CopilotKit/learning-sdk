import hashlib
import unittest

from learning_sdk import EvidenceSubmissionError, EvidenceSubmitter
from test_grant import FakeIntelligence, json_reply

BATCH = dict(
    source_id="importer",
    batch_id="attempt:1",
    trajectory_id="session:1",
    app_user_id="verified-user",
    format="ag-ui",
    content='[{"type":"CUSTOM","name":"checkout.finished"}]',
)
RECEIPT = dict(
    sourceId="importer",
    batchId="attempt:1",
    trajectoryId="session:1",
    revisionId="revision-1",
    eventCount=1,
    sha256=hashlib.sha256(BATCH["content"].encode()).hexdigest(),
)


class EvidenceTest(unittest.TestCase):
    def setUp(self):
        self.server = FakeIntelligence(json_reply(201, RECEIPT))
        self.addCleanup(self.server.close)
        self.client = EvidenceSubmitter(
            app_api_url=self.server.url,
            organization_id="org",
            project_id="42",
            api_key="test-key",
        )

    def test_receipt_replay_preserves_source_and_bytes(self):
        self.assertEqual(self.client.submit(**BATCH), RECEIPT)
        self.server.reply = json_reply(200, RECEIPT)
        self.assertEqual(self.client.submit(**BATCH), RECEIPT)
        first, second = self.server.requests
        self.assertEqual(
            first["path"],
            "/api/v2/organizations/org/projects/42/learning-evidence/sources/importer/batches",
        )
        self.assertEqual(first["body"], second["body"])
        self.assertEqual(first["body"]["content"], BATCH["content"])
        self.assertEqual(first["headers"]["Authorization"], "Bearer test-key")

    def test_refuses_mismatched_receipt_and_conflicting_retry(self):
        self.server.reply = json_reply(200, dict(RECEIPT, trajectoryId="wrong"))
        with self.assertRaisesRegex(EvidenceSubmissionError, "^INVALID_RECEIPT$"):
            self.client.submit(**BATCH)
        self.server.reply = json_reply(
            409, {"code": "IDEMPOTENCY_KEY_CONFLICT", "detail": "private content"}
        )
        with self.assertRaisesRegex(
            EvidenceSubmissionError, "^IDEMPOTENCY_KEY_CONFLICT$"
        ):
            self.client.submit(**BATCH)

    def test_refuses_unsafe_path_and_oversized_content(self):
        for patch in [{"source_id": "../private"}, {"content": "é" * 524289}]:
            with (
                self.subTest(patch=list(patch)),
                self.assertRaisesRegex(EvidenceSubmissionError, "^INVALID_BATCH$"),
            ):
                self.client.submit(**{**BATCH, **patch})
        self.assertEqual(self.server.requests, [])

    def test_project_org_and_subject_follow_wire_limits(self):
        org = "é" * 200
        from urllib.parse import quote

        client = EvidenceSubmitter(
            app_api_url=self.server.url,
            organization_id=org,
            project_id="2147483647",
            api_key="test-key",
        )
        self.assertEqual(client.submit(**BATCH), RECEIPT)
        self.assertIn(
            "/organizations/" + quote(org, safe="") + "/projects/2147483647/",
            self.server.requests[0]["path"],
        )
        for invalid in ["proj", "0", "01", "2147483648"]:
            with self.assertRaisesRegex(
                EvidenceSubmissionError, "^INVALID_SUBMISSION_CONFIG$"
            ):
                EvidenceSubmitter(
                    app_api_url=self.server.url,
                    organization_id="org",
                    project_id=invalid,
                    api_key="test-key",
                )
        with self.assertRaisesRegex(EvidenceSubmissionError, "^INVALID_BATCH$"):
            client.submit(**{**BATCH, "app_user_id": "bad\u0085user"})
        self.assertEqual(len(self.server.requests), 1)

    def test_sealed_count_can_exceed_one_files_event_limit(self):
        import json

        full = {
            **BATCH,
            "content": json.dumps(
                [{"id": str(n), "type": "CUSTOM"} for n in range(4096)]
            ),
        }
        more = {
            **BATCH,
            "batch_id": "attempt:2",
            "content": '[{"id":"late","type":"CUSTOM"}]',
        }
        first = dict(
            RECEIPT,
            revisionId="first",
            eventCount=4096,
            sha256=hashlib.sha256(full["content"].encode()).hexdigest(),
        )
        second = dict(
            RECEIPT,
            revisionId="second",
            batchId="attempt:2",
            eventCount=4097,
            sha256=hashlib.sha256(more["content"].encode()).hexdigest(),
        )
        for batch, receipt, status in [
            (full, first, 201),
            (more, second, 201),
            (full, first, 200),
            (more, second, 200),
        ]:
            self.server.reply = json_reply(status, receipt)
            self.assertEqual(self.client.submit(**batch), receipt)
