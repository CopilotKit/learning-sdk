import time
import unittest
import uuid

import httpx
from fake import Fake, body, reply

from learning_sdk import LearningError
from learning_sdk._token import CaptureTokenPayload, CaptureTokenSigner, decode_capture_token

JOIN = "POST /api/trajectories/join"

# The npm server package signs the same bytes: tests/server-capture.test.ts checks this token too.
VECTOR = (
    "v1.eyJqb2luVG9rZW4iOiJqb2luLTEiLCJzb2NrZXRVcmwiOiJ3c3M6Ly9yZWFsdGltZS5pbnRlbGxpZ2VuY2UuY29w"
    "aWxvdGtpdC5haS9jbGllbnQiLCJ0cmFqZWN0b3J5SWQiOiIxMTExMTExMS0xMTExLTQxMTEtODExMS0xMTExMTExMTEx"
    "MTEiLCJ1c2VyIjoiYnE3SXFkVWVaQ0pDQlN1UWVFczdvQSIsImlzc3VlZEF0IjoxNzAwMDAwMDAwMDAwLCJleHBpcmVz"
    "QXQiOjE3MDAwMDAwMzAwMDB9.yf0DqKL7nXJL_-vP_LfJZmOeqTwBBNEz8tf05KDCa1Y"
)


def joins(
    closed: set[str] | None = None, status: int = 409, code: str = "TRAJECTORY_CLOSED"
) -> Fake:
    def join(request: httpx.Request) -> httpx.Response:
        trajectory_id = body(request)["trajectoryId"]
        if closed is not None and trajectory_id in closed:
            return reply(status, {"code": code})
        return reply(200, {"trajectoryId": trajectory_id, "joinToken": f"join-{trajectory_id}"})

    return Fake({JOIN: join})


class CaptureTokenTest(unittest.TestCase):
    def test_mints_a_token_for_a_server_generated_trajectory(self) -> None:
        fake = joins()
        before = int(time.time() * 1000)
        minted = fake.sync().capture.create_token(
            user_id="user_7", user_name="Ada", learning_space_ids=["space_1"]
        )
        self.assertEqual(uuid.UUID(minted.trajectory_id).version, 4)
        self.assertEqual(
            body(fake.calls[0]),
            {
                "trajectoryId": minted.trajectory_id,
                "endUserId": "user_7",
                "appUserName": "Ada",
                "learningContainerIds": ["space_1"],
            },
        )
        payload = decode_capture_token(minted.token)
        assert payload is not None
        self.assertEqual(payload.join_token, f"join-{minted.trajectory_id}")
        self.assertEqual(payload.socket_url, "wss://realtime.intelligence.copilotkit.ai/client")
        self.assertGreaterEqual(payload.issued_at, before)
        self.assertEqual(payload.expires_at - payload.issued_at, 30_000)
        self.assertEqual(int(minted.expires_at.timestamp() * 1000), payload.expires_at)

    def test_resumes_the_same_trajectory(self) -> None:
        fake = joins()
        capture = fake.sync().capture
        first = capture.create_token(user_id="u")
        again = capture.create_token(user_id="u", resume=first.token)
        self.assertEqual(again.trajectory_id, first.trajectory_id)
        first_payload = decode_capture_token(first.token)
        again_payload = decode_capture_token(again.token)
        assert first_payload is not None and again_payload is not None
        self.assertEqual(again_payload.issued_at, first_payload.issued_at)

    def test_never_resumes_another_users_or_a_forged_token(self) -> None:
        capture = joins().sync().capture
        first = capture.create_token(user_id="u")
        self.assertNotEqual(
            capture.create_token(user_id="other", resume=first.token).trajectory_id,
            first.trajectory_id,
        )
        forged = joins().sync(api_key="another-key").capture.create_token(user_id="u")
        self.assertNotEqual(
            capture.create_token(user_id="u", resume=forged.token).trajectory_id,
            forged.trajectory_id,
        )
        self.assertTrue(capture.create_token(user_id="u", resume="garbage").trajectory_id)

    def test_rotates_when_the_resumed_trajectory_closed(self) -> None:
        for status, code in (
            (409, "TRAJECTORY_CLOSED"),
            (404, "NOT_FOUND"),
            (409, "TRAJECTORY_APP_USER_CONFLICT"),
        ):
            with self.subTest(code=code):
                closed: set[str] = set()
                fake = joins(closed, status, code)
                capture = fake.sync().capture
                first = capture.create_token(user_id="u")
                closed.add(first.trajectory_id)
                rotated = capture.create_token(user_id="u", resume=first.token)
                self.assertNotEqual(rotated.trajectory_id, first.trajectory_id)
                self.assertEqual(len(fake.paths()), 3)

    def test_reports_other_join_failures(self) -> None:
        fake = Fake({JOIN: reply(403, {"code": "FORBIDDEN"})})
        with self.assertRaises(LearningError) as caught:
            fake.sync().capture.create_token(user_id="u")
        self.assertEqual(caught.exception.code, "FORBIDDEN")

    def test_refuses_an_access_token_a_missing_user_and_a_bad_reply(self) -> None:
        with self.assertRaises(LearningError) as caught:
            Fake().sync(
                api_key=None, access_token="t", organization_id="o", project_id="p"
            ).capture.create_token(user_id="u")
        self.assertEqual(caught.exception.code, "FORBIDDEN")
        with self.assertRaises(LearningError) as caught:
            joins().sync().capture.create_token(user_id=" ")
        self.assertEqual(caught.exception.code, "INVALID_ARGUMENT")
        bad = Fake({JOIN: reply(200, {"trajectoryId": "other", "joinToken": "j"})})
        with self.assertRaises(LearningError) as caught:
            bad.sync().capture.create_token(user_id="u")
        self.assertEqual(caught.exception.code, "INVALID_RESPONSE")

    def test_signs_like_the_npm_package(self) -> None:
        signer = CaptureTokenSigner("cpk_test_key")
        token = signer.sign(
            CaptureTokenPayload(
                join_token="join-1",
                socket_url="wss://realtime.intelligence.copilotkit.ai/client",
                trajectory_id="11111111-1111-4111-8111-111111111111",
                user=signer.user_digest("user-1"),
                issued_at=1700000000000,
                expires_at=1700000030000,
            )
        )
        self.assertEqual(token, VECTOR)
        self.assertIsNotNone(signer.verify(VECTOR, "user-1"))
        self.assertIsNone(signer.verify(VECTOR, "user-2"))
        self.assertIsNone(CaptureTokenSigner("other").verify(VECTOR, "user-1"))
