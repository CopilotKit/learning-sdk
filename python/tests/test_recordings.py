import hashlib
import unittest

import httpx
from fake import ROOT, Fake, body, reply

from learning_sdk import LearningError

USER = dict(api_key=None, access_token="member", organization_id="org_1", project_id="42")
WORKFLOW = f"{ROOT}/learning/workflows/review"
PATH = f"{WORKFLOW}/recordings/lesson"
PROOF = b"proof"
DIGEST = hashlib.sha256(PROOF).hexdigest()
RECORDING = {
    "workflowId": "review",
    "recordingId": "lesson",
    "interpretationId": "interpretation",
    "graphFragmentId": "f1",
    "createdBy": "pm",
    "canWithdraw": True,
    "createdAt": "2026-12-12T10:00:00Z",
    "manifest": {
        "recordingId": "lesson",
        "frames": [{"index": 3, "bytes": 5, "contentType": "image/png", "sha256": DIGEST}],
    },
    "transcript": None,
    "graph": {"states": [], "actions": [], "uncertainties": ["No confirmation"]},
}


def fixture():
    return Fake(
        {
            f"GET {WORKFLOW}/recordings": reply(200, {"items": [RECORDING], "nextCursor": None}),
            f"GET {PATH}": reply(200, RECORDING),
            f"GET {PATH}/evidence/frames/3": httpx.Response(
                200, content=PROOF, headers={"Content-Type": "image/png", "etag": f'"{DIGEST}"'}
            ),
            f"DELETE {PATH}": reply(204),
        }
    )


class RecordingsTest(unittest.TestCase):
    def test_parts_require_matching_digests_and_live_access(self):
        fake = fixture()
        with fake.sync(**USER) as client:
            at = client.recordings.get("review", "lesson")
            self.assertIsNone(at.transcript)
            self.assertEqual(at.graph.uncertainties, ["No confirmation"])
            self.assertEqual(client.recordings.download_frame(at, 3), PROOF)
            frame = f"GET {PATH}/evidence/frames/3"
            fake.routes[frame] = httpx.Response(
                200, content=b"other", headers={"Content-Type": "image/png", "etag": f'"{DIGEST}"'}
            )
            with self.assertRaises(LearningError) as caught:
                client.recordings.download_frame(at, 3)
            self.assertEqual(caught.exception.code, "INVALID_RESPONSE")
            with self.assertRaises(LearningError):
                client.recordings.download_narration(at)
            client.recordings.withdraw("review", "lesson", idempotency_key="withdraw-1")
            self.assertEqual(fake.calls[-1].headers["idempotency-key"], "withdraw-1")
            fake.routes[frame] = reply(404, {"code": "LEARNING_RESOURCE_NOT_FOUND"})
            with self.assertRaises(LearningError) as caught:
                client.recordings.download_frame(at, 3)
            self.assertEqual(caught.exception.code, "NOT_FOUND")

    def test_denies_project_key_before_reading_evidence(self):
        fake = fixture()
        with fake.sync() as client, self.assertRaises(LearningError) as caught:
            client.recordings.get("review", "lesson")
        self.assertEqual(caught.exception.code, "FORBIDDEN")
        self.assertEqual(fake.calls, [])


class AsyncRecordingTest(unittest.IsolatedAsyncioTestCase):
    async def test_read_and_retry(self):
        fake = fixture()
        job = {
            "operationId": "op",
            "version": 1,
            "kind": "revise",
            "state": "queued",
            "step": "queued",
            "progress": {"done": 0, "total": 1},
            "result": None,
            "error": None,
            "createdAt": "2026-12-12T10:00:00Z",
            "startedAt": None,
            "finishedAt": None,
        }
        jobs = f"{ROOT}/learning/model-operations"
        fake.routes[f"POST {WORKFLOW}/revisions"] = reply(202, job)
        fake.routes[f"GET {jobs}/op"] = reply(200, job)
        fake.routes[f"GET {jobs}"] = reply(200, {"items": [job], "nextCursor": None})
        async with fake.async_(**USER) as client:
            at = (await client.recordings.list("review")).items[0]
            self.assertEqual(await client.recordings.download_frame(at, 3), PROOF)
            receipt = await client.operations.retry_generation(
                "review", expected_version=1, idempotency_key="go"
            )
            self.assertEqual(body(fake.calls[-1]), {"retryGeneration": True})
            self.assertEqual(fake.calls[-1].headers["if-match"], '"1"')
            self.assertEqual((await client.operations.get(receipt.operation_id)).progress.total, 1)
            self.assertEqual(
                [op.kind async for op in client.operations.list(state="queued")], ["revise"]
            )
            self.assertEqual(fake.calls[-1].url.params["state"], "queued")
