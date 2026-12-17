import hashlib
import unittest

import httpx
from fake import ROOT, Fake, body, reply
from learning_sdk import EvidenceReceipt, LearningError, RevisionRef

SOURCE = f"{ROOT}/learning/evidence/sources/src_1"
AT = RevisionRef(source_id="src_1", trajectory_id="t/1", revision_id="r1")
REVISION = f"{SOURCE}/trajectories/t%2F1/revisions/r1"


def receipt(request: httpx.Request) -> httpx.Response:
    sent = body(request)
    return reply(
        201,
        {
            "batchId": request.headers["idempotency-key"],
            "sourceId": "src_1",
            "trajectoryId": sent["trajectoryId"],
            "revisionId": "r1",
            "eventCount": 3,
            "sha256": hashlib.sha256(sent["content"].encode()).hexdigest(),
        },
    )


class EvidenceTest(unittest.TestCase):
    def test_submits_a_file_and_checks_the_receipt(self) -> None:
        fake = Fake({f"POST {SOURCE}/batches": receipt})
        got = fake.sync().evidence.submit(
            source_id="src_1",
            batch_id="batch-1",
            trajectory_id="t1",
            user_id="user_7",
            format="claude-code",
            content='{"type":"user"}\n',
            gaps=["tool-output"],
        )
        self.assertIsInstance(got, EvidenceReceipt)
        self.assertEqual((got.revision_id, got.event_count), ("r1", 3))
        sent = fake.calls[-1]
        self.assertEqual(sent.headers["idempotency-key"], "batch-1")
        self.assertEqual(
            body(sent),
            {
                "trajectoryId": "t1",
                "endUserId": "user_7",
                "format": "claude-code",
                "content": '{"type":"user"}\n',
                "gaps": ["tool-output"],
            },
        )

    def test_refuses_a_receipt_for_other_bytes(self) -> None:
        def wrong_digest(request: httpx.Request) -> httpx.Response:
            return reply(201, {**receipt(request).json(), "sha256": "0" * 64})

        fake = Fake({f"POST {SOURCE}/batches": wrong_digest})
        with self.assertRaises(LearningError) as caught:
            fake.sync().evidence.submit(
                source_id="src_1",
                batch_id="b",
                trajectory_id="t",
                user_id="u",
                format="atif",
                content="x",
            )
        self.assertEqual(caught.exception.code, "INVALID_RESPONSE")

    def test_checks_arguments_before_sending(self) -> None:
        fake = Fake()
        learning = fake.sync()
        for options in (
            {"batch_id": "has space"},
            {"batch_id": "slash/slash"},
            {"source_id": "source/1"},
            {"trajectory_id": ".trajectory"},
            {"content": ""},
            {"content": "x" * (1024 * 1024 + 1)},
            {"user_id": ""},
            {"user_id": "id\u0085"},
            {"user_id": "😀" * 513},
            {"gaps": ["gap"] * 65},
            {"gaps": ["😀" * 129]},
        ):
            arguments = {
                "source_id": "s",
                "batch_id": "b",
                "trajectory_id": "t",
                "user_id": "u",
                "format": "atif",
                "content": "x",
                **options,
            }
            with self.subTest(options=list(options)), self.assertRaises(LearningError) as caught:
                learning.evidence.submit(**arguments)  # type: ignore[arg-type]
            self.assertEqual(caught.exception.code, "INVALID_ARGUMENT")
        self.assertEqual(fake.calls, [])

    def test_reads_revisions_ranges_and_events(self) -> None:
        revision = {"sourceId": "src_1", "trajectoryId": "t/1", "revisionId": "r1", "eventCount": 2}
        fake = Fake(
            {
                f"GET {ROOT}/learning/evidence/revisions": reply(
                    200, {"items": [revision], "nextCursor": None}
                ),
                f"GET {REVISION}": lambda request: reply(
                    200,
                    {
                        **revision,
                        "ranges": [{**revision, "sequence": 1}],
                        "nextCursor": None,
                        **(
                            {
                                "metadata": {
                                    "agent": {
                                        "name": "agent",
                                        "version": "2",
                                        "extra": {"provider": "example"},
                                    }
                                }
                            }
                            if request.url.params.get("include") == "metadata"
                            else {}
                        ),
                    },
                ),
                f"GET {REVISION}/events": reply(
                    200, {"items": [{"id": "e1", "event": {"a": 1}}], "nextCursor": None}
                ),
                f"GET {REVISION}/event": reply(200, {"id": "e1", "offset": 0, "event": {"a": 1}}),
            }
        )
        evidence = fake.sync().evidence
        page = evidence.list_revisions(trajectory_id="t/1", thread_id="th_1")
        self.assertEqual(page.items[0].event_count, 2)
        self.assertEqual(fake.calls[-1].url.params["threadId"], "th_1")
        self.assertEqual(evidence.get_revision(AT).revision_id, "r1")
        self.assertNotIn("include", fake.calls[-1].url.params)
        metadata = evidence.get_revision(AT, include_metadata=True).metadata
        assert metadata is not None and metadata.agent is not None
        self.assertEqual(metadata.agent.extra, {"provider": "example"})
        self.assertEqual(fake.calls[-1].url.params["include"], "metadata")
        self.assertEqual(evidence.list_ranges(AT, limit=5).items[0].sequence, 1)
        self.assertEqual(list(evidence.list_events(AT))[0].event, {"a": 1})
        event = evidence.get_event(AT, "e1")
        self.assertEqual((event.id, event.offset), ("e1", 0))
        self.assertEqual(fake.calls[-1].url.params["eventId"], "e1")


class SourcesAndUsersTest(unittest.TestCase):
    def test_lists_reads_and_switches_sources(self) -> None:
        sources = f"{ROOT}/learning/evidence/sources"
        fake = Fake(
            {
                f"GET {sources}": reply(
                    200, {"items": [{"sourceId": "src_1", "access": "granted"}], "nextCursor": None}
                ),
                f"GET {sources}/src_1/health": reply(
                    200, {"sourceId": "src_1", "actions": {"grantConsent": True}}
                ),
                f"PUT {sources}/src_1": reply(204),
            }
        )
        learning = fake.sync()
        self.assertEqual(learning.sources.list().items[0].access, "granted")
        self.assertTrue(learning.sources.get("src_1").actions.grant_consent)
        learning.sources.set_access("src_1", access="revoked", authority="operator")
        self.assertEqual(body(fake.calls[-1]), {"access": "revoked", "authority": "operator"})
        with self.assertRaises(LearningError):
            learning.sources.set_access("src_1", access="maybe", authority="operator")  # type: ignore[arg-type]

    def test_erases_a_user(self) -> None:
        path = f"{ROOT}/learning/evidence/subjects/user%207"
        fake = Fake({f"DELETE {path}": reply(202)})
        learning = fake.sync()
        learning.users.erase("user 7", idempotency_key="erase-1")
        self.assertEqual(fake.calls[-1].headers["idempotency-key"], "erase-1")
        learning.users.erase("user 7")
        self.assertRegex(fake.calls[-1].headers["idempotency-key"], r"^[0-9a-f-]{36}$")
