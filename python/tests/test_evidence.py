import asyncio
import hashlib
import socket
import time
import unittest

from fake_intelligence import FakeIntelligence, json_reply, no_content
from learning_sdk import EvidenceClient, LearningError

BATCH = dict(
    source_id="importer",
    batch_id="attempt:1",
    trajectory_id="session:1",
    end_user_id="verified-user",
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
        self.client = EvidenceClient(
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
            "/api/v2/organizations/org/projects/42/learning/evidence/sources/importer/batches",
        )
        self.assertEqual(first["body"], second["body"])
        self.assertEqual(first["body"]["content"], BATCH["content"])
        # The batch ID is the Idempotency-Key header (submitEvidenceBatch), not a body field.
        self.assertNotIn("batchId", first["body"])
        self.assertEqual(first["headers"]["Idempotency-Key"], BATCH["batch_id"])
        self.assertEqual(first["headers"]["Authorization"], "Bearer test-key")

    def test_refuses_mismatched_receipt_and_conflicting_retry(self):
        self.server.reply = json_reply(200, dict(RECEIPT, trajectoryId="wrong"))
        with self.assertRaisesRegex(LearningError, "^INVALID_RECEIPT$"):
            self.client.submit(**BATCH)
        self.server.reply = json_reply(
            409, {"code": "IDEMPOTENCY_KEY_CONFLICT", "detail": "private content"}
        )
        with self.assertRaisesRegex(LearningError, "^IDEMPOTENCY_KEY_CONFLICT$"):
            self.client.submit(**BATCH)

    def test_refuses_unusable_content_and_batch_ids_before_a_request(self):
        for patch in [
            {"content": "é" * 524289},
            {"content": ""},
            {"content": "\ud800"},
            {"batch_id": "not\nascii"},
            {"batch_id": "x" * 129},
        ]:
            with (
                self.subTest(patch=list(patch)),
                self.assertRaisesRegex(LearningError, "^INVALID_REQUEST$"),
            ):
                self.client.submit(**{**BATCH, **patch})
        self.assertEqual(self.server.requests, [])

    def test_a_source_id_is_one_path_segment_and_the_batch_id_is_the_idempotency_key(
        self,
    ):
        self.server.reply = json_reply(201, dict(RECEIPT, sourceId="../private"))
        self.client.submit(**{**BATCH, "source_id": "../private"})
        [request] = self.server.requests
        self.assertIn("/sources/..%2Fprivate/batches", request["path"])
        self.assertEqual(request["headers"]["Idempotency-Key"], BATCH["batch_id"])

    def test_requires_org_and_project_and_encodes_them_into_the_path(self):
        from urllib.parse import quote

        org = "é org/1"
        client = EvidenceClient(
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
        for invalid in ["proj", "0", "01", ""]:
            with self.assertRaisesRegex(LearningError, "^INVALID_CONFIG$"):
                EvidenceClient(
                    app_api_url=self.server.url,
                    organization_id="org",
                    project_id=invalid,
                    api_key="test-key",
                )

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

    def test_retries_same_bytes_after_real_network_failures(self):
        def disconnected(handler):
            handler.connection.shutdown(socket.SHUT_RDWR)

        def cutoff(handler):
            handler.send_response(201)
            handler.send_header("Content-Type", "application/json")
            handler.send_header("Content-Length", "200")
            handler.end_headers()
            handler.wfile.write(b'{"sourceId":')

        def empty(handler):
            handler.send_response(201)
            handler.send_header("Content-Type", "application/json")
            handler.send_header("Content-Length", "0")
            handler.end_headers()

        def deadline(_handler):
            time.sleep(0.25)

        client = EvidenceClient(
            app_api_url=self.server.url,
            organization_id="org",
            project_id="42",
            api_key="test-key",
            timeout=0.10,
        )
        unavailable = {"error": {"code": "DEPENDENCY_UNAVAILABLE", "retryable": True}}
        for fault, status, code, server_code in [
            (disconnected, 503, "CONNECTION_FAILED", None),
            (
                json_reply(503, unavailable),
                503,
                "REQUEST_REFUSED",
                "DEPENDENCY_UNAVAILABLE",
            ),
            (deadline, 504, "TIMEOUT", None),
            (cutoff, 502, "RECEIPT_UNCONFIRMED", None),
            (empty, 502, "RECEIPT_UNCONFIRMED", None),
        ]:
            with self.subTest(code=code, fault=fault.__name__):
                start = len(self.server.requests)
                self.server.reply = fault
                with self.assertRaises(LearningError) as caught:
                    client.submit(**BATCH)
                self.assertEqual(str(caught.exception), code)
                self.assertEqual(caught.exception.status, status)
                self.assertEqual(caught.exception.code, code)
                self.assertEqual(caught.exception.server_code, server_code)
                self.assertTrue(caught.exception.retryable)
                self.assertEqual(len(self.server.requests), start + 1)
                self.server.reply = json_reply(200, RECEIPT)
                self.assertEqual(client.submit(**BATCH), RECEIPT)
                before, after = self.server.requests[start:]
                self.assertEqual(before["body"], after["body"])

    def test_adds_safe_server_metadata_and_rejects_empty_seal(self):
        def html(handler):
            handler.send_response(200)
            handler.send_header("Content-Type", "text/html")
            handler.send_header("Content-Length", "15")
            handler.end_headers()
            handler.wfile.write(b"<html>ok</html>")

        for reply, code, server_code, retryable in [
            (
                json_reply(
                    403, {"error": {"code": "SOURCE_REVOKED", "retryable": False}}
                ),
                "REQUEST_REFUSED",
                "SOURCE_REVOKED",
                False,
            ),
            (
                json_reply(429, {"code": "invalid secret value"}),
                "REQUEST_REFUSED",
                None,
                True,
            ),
            (
                json_reply(
                    503, {"code": "LEARNING_DELIVERY_UNAVAILABLE", "retryable": False}
                ),
                "REQUEST_REFUSED",
                "LEARNING_DELIVERY_UNAVAILABLE",
                False,
            ),
            (
                json_reply(400, {"code": "VALIDATION_FAILED"}),
                "REQUEST_REFUSED",
                "VALIDATION_FAILED",
                False,
            ),
            (
                json_reply(200, dict(RECEIPT, eventCount=0)),
                "INVALID_RECEIPT",
                None,
                False,
            ),
            (html, "INVALID_RECEIPT", None, False),
        ]:
            with self.subTest(code=code, server_code=server_code):
                self.server.reply = reply
                with self.assertRaises(LearningError) as caught:
                    self.client.submit(**BATCH)
                self.assertEqual(caught.exception.code, code)
                self.assertEqual(caught.exception.server_code, server_code)
                self.assertEqual(caught.exception.retryable, retryable)

    def test_cancellation_passes_through_unchanged(self):
        def cancelled(_request, _timeout):
            raise asyncio.CancelledError

        client = EvidenceClient(
            app_api_url="https://app.example",
            organization_id="org",
            project_id="42",
            api_key="test-key",
            transport=cancelled,
        )
        with self.assertRaises(asyncio.CancelledError):
            client.submit(**BATCH)


class EvidenceReadsTest(unittest.TestCase):
    PATH = "/api/v2/organizations/org/projects/42/learning/evidence"
    LOCATOR = dict(
        source_id="importer", trajectory_id="session:1", revision_id="revision-1"
    )
    SUMMARY = dict(
        batchId="attempt:1",
        sourceId="importer",
        trajectoryId="session:1",
        revisionId="revision-1",
        eventCount=2,
        sha256="0" * 64,
        rangeStart=0,
        cutoff="2026-01-01T00:00:00.000Z",
        gaps=[],
        format="ag-ui",
        converterVersion="1",
    )

    def setUp(self):
        self.server = FakeIntelligence(json_reply(200, {}))
        self.addCleanup(self.server.close)
        self.client = EvidenceClient(
            app_api_url=self.server.url,
            organization_id="org",
            project_id="42",
            api_key="test-key",
        )

    def test_lists_revisions_and_follows_the_cursor(self):
        self.server.reply = json_reply(200, {"items": [], "nextCursor": "c1"})
        first = self.client.list_revisions(trajectory_id="session:1", limit=1)
        self.assertEqual(first, {"items": [], "nextCursor": "c1"})
        self.server.reply = json_reply(
            200, {"items": [self.SUMMARY], "nextCursor": None}
        )
        second = self.client.list_revisions(
            trajectory_id="session:1", cursor=first["nextCursor"]
        )
        self.assertEqual(second["items"], [self.SUMMARY])
        one, two = self.server.requests
        self.assertEqual(one["method"], "GET")
        self.assertEqual(
            one["path"], f"{self.PATH}/revisions?trajectoryId=session%3A1&limit=1"
        )
        self.assertIn("cursor=c1", two["path"])

    def test_reads_a_manifest_events_and_one_event(self):
        event = {"id": "evt/1", "event": {"type": "CUSTOM"}}
        self.server.reply = json_reply(
            200,
            {
                **self.SUMMARY,
                "ranges": [dict(self.SUMMARY, sequence=1)],
                "nextCursor": "r2",
            },
        )
        manifest = self.client.read_revision(**self.LOCATOR)
        # The wire names the page ``ranges`` with a top-level ``nextCursor``.
        self.assertEqual(
            manifest,
            {
                **self.SUMMARY,
                "items": [dict(self.SUMMARY, sequence=1)],
                "nextCursor": "r2",
            },
        )
        self.assertNotIn("include", self.server.requests[0]["path"])
        metadata = {"agent": {"name": "agent", "version": "1", "extra": None}}
        self.server.reply = json_reply(
            200,
            {**self.SUMMARY, "ranges": [], "nextCursor": None, "metadata": metadata},
        )
        with_metadata = self.client.read_revision(**self.LOCATOR, include="metadata")
        self.assertEqual(with_metadata["metadata"], metadata)
        self.assertTrue(self.server.requests[1]["path"].endswith("?include=metadata"))
        self.server.reply = json_reply(200, {"items": [event], "nextCursor": None})
        self.assertEqual(self.client.read_events(**self.LOCATOR)["items"], [event])
        self.server.reply = json_reply(200, {"offset": 0, **event})
        self.assertEqual(
            self.client.read_event(**self.LOCATOR, event_id="evt/1")["id"], "evt/1"
        )
        base = f"{self.PATH}/sources/importer/trajectories/session%3A1/revisions/revision-1"
        self.assertEqual(
            [r["path"] for r in self.server.requests],
            [
                base,
                f"{base}?include=metadata",
                f"{base}/events",
                f"{base}/event?eventId=evt%2F1",
            ],
        )

    def test_lists_sources_and_reads_health(self):
        health = {"sourceId": "importer", "access": "granted"}
        self.server.reply = json_reply(200, {"items": [health], "nextCursor": None})
        self.assertEqual(self.client.list_sources()["items"], [health])
        self.server.reply = json_reply(200, health)
        self.assertEqual(self.client.read_source_health("importer"), health)
        self.assertEqual(
            self.server.requests[1]["path"], f"{self.PATH}/sources/importer/health"
        )

    def test_refuses_a_malformed_read_and_reports_the_servers_code(self):
        self.server.reply = json_reply(200, {"items": "nope", "nextCursor": None})
        with self.assertRaises(LearningError) as malformed:
            self.client.list_sources()
        self.assertEqual(
            (malformed.exception.code, malformed.exception.status),
            ("INVALID_RESPONSE", 502),
        )
        self.server.reply = json_reply(404, {"code": "SOURCE_NOT_FOUND"})
        with self.assertRaises(LearningError) as missing:
            self.client.read_source_health("missing")
        self.assertEqual(
            (
                missing.exception.code,
                missing.exception.status,
                missing.exception.server_code,
                missing.exception.retryable,
            ),
            ("REQUEST_REFUSED", 404, "SOURCE_NOT_FOUND", False),
        )

    def test_authorizes_a_source_and_records_or_withdraws_consent(self):
        self.server.reply = no_content
        self.client.set_source_access(
            "importer", access="granted", authority="operator"
        )
        self.client.grant_consent("importer")
        self.client.withdraw_consent("importer")
        self.assertEqual(
            [(r["method"], r["path"], r["body"]) for r in self.server.requests],
            [
                (
                    "PUT",
                    f"{self.PATH}/sources/importer",
                    {"access": "granted", "authority": "operator"},
                ),
                (
                    "PUT",
                    f"{self.PATH}/sources/importer",
                    {"access": "granted", "authority": "contributor"},
                ),
                (
                    "PUT",
                    f"{self.PATH}/sources/importer",
                    {"access": "revoked", "authority": "contributor"},
                ),
            ],
        )
        self.server.reply = json_reply(403, {"code": "FORBIDDEN"})
        with self.assertRaises(LearningError) as caught:
            self.client.grant_consent("importer")
        self.assertEqual(
            (caught.exception.code, caught.exception.status), ("REQUEST_REFUSED", 403)
        )

    def test_erases_an_end_user_with_the_credential_that_submitted_their_data(self):
        from urllib.parse import quote

        self.server.reply = no_content
        self.client.erase_subject("user/with space@example.com")
        [request] = self.server.requests
        self.assertEqual(request["method"], "DELETE")
        self.assertEqual(
            request["path"],
            f"{self.PATH}/subjects/" + quote("user/with space@example.com", safe=""),
        )
        self.assertEqual(request["headers"]["Authorization"], "Bearer test-key")
        # eraseEvidenceSubject requires an Idempotency-Key: random by default.
        self.assertRegex(request["headers"]["Idempotency-Key"], r"^[0-9a-f-]{36}$")
        self.client.erase_subject("user", idempotency_key="erase:7")
        self.assertEqual(
            self.server.requests[1]["headers"]["Idempotency-Key"], "erase:7"
        )
        for bad in ("",):
            with self.assertRaisesRegex(LearningError, "^INVALID_REQUEST$"):
                self.client.erase_subject(bad)
        with self.assertRaisesRegex(LearningError, "^INVALID_REQUEST$"):
            self.client.erase_subject("u", idempotency_key="bad key")
        self.assertEqual(len(self.server.requests), 2)

    def test_erases_with_a_project_key_and_reports_a_403_for_a_shared_subject(self):
        # A Project key may erase only a subject that its own sources hold. A subject that a
        # Recording or a person's source also holds is a 403.
        self.server.reply = no_content
        self.client.erase_subject("mine")
        # The code is what a local App API sends for this case.
        self.server.reply = json_reply(
            403, {"code": "ORG_ACCESS_DENIED", "retryable": False}
        )
        with self.assertRaises(LearningError) as caught:
            self.client.erase_subject("shared")
        error = caught.exception
        self.assertEqual(
            (error.code, error.status, error.server_code, error.retryable),
            ("REQUEST_REFUSED", 403, "ORG_ACCESS_DENIED", False),
        )
        for request in self.server.requests:
            self.assertEqual(request["headers"]["Authorization"], "Bearer test-key")

    def test_maps_erasure_refusals(self):
        cases = [
            (403, {"code": "FORBIDDEN", "retryable": False}, "REQUEST_REFUSED", False),
            (
                409,
                {"code": "IDEMPOTENCY_KEY_CONFLICT", "retryable": False},
                "IDEMPOTENCY_KEY_CONFLICT",
                False,
            ),
            (
                409,
                {"code": "IDEMPOTENCY_IN_PROGRESS", "retryable": True},
                "REQUEST_REFUSED",
                True,
            ),
        ]
        for status, body, code, retryable in cases:
            self.server.reply = json_reply(status, body)
            with self.assertRaises(LearningError) as caught:
                self.client.erase_subject("u")
            self.assertEqual(
                (caught.exception.code, caught.exception.retryable), (code, retryable)
            )

    def test_asks_a_token_provider_on_every_request(self):
        tokens = iter(["a", "b"])
        self.server.reply = json_reply(200, {"items": [], "nextCursor": None})
        client = EvidenceClient(
            app_api_url=self.server.url,
            organization_id="org",
            project_id="42",
            api_key=lambda: next(tokens),
        )
        client.list_sources()
        client.list_sources()
        self.assertEqual(
            [r["headers"]["Authorization"] for r in self.server.requests],
            ["Bearer a", "Bearer b"],
        )
        with self.assertRaises(LearningError) as caught:
            client.list_sources()
        self.assertEqual(caught.exception.code, "CREDENTIAL_UNAVAILABLE")
