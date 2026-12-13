import time
import unittest
import uuid
from unittest.mock import patch

import httpx
from fake import ROOT, Fake, body, reply
from learning_sdk import LearningError
from learning_sdk._token import (
    CaptureTokenPayload,
    CaptureTokenSigner,
    decode_capture_token,
)

JOIN = "POST /api/trajectories/join"
TEST_ID = "33333333-3333-4333-8333-333333333333"
PROOF_ID = "44444444-4444-4444-8444-444444444444"

# The npm server package signs the same bytes: tests/server-capture.test.ts checks this token too.
VECTOR = (
    "v1.eyJqb2luVG9rZW4iOiJqb2luLTEiLCJzb2NrZXRVcmwiOiJ3c3M6Ly9yZWFsdGltZS5pbnRlbGxpZ2VuY2UuY29waWx"
    "vdGtpdC5haS9jbGllbnQiLCJ0cmFqZWN0b3J5SWQiOiIxMTExMTExMS0xMTExLTQxMTEtODExMS0xMTExMTExMTExMTEiL"
    "CJzZXR1cFRlc3REaWdlc3QiOiI5aUlxRVFidV9rOXJKVEFxblpZOC1yb1V2dF92ck1MREVaWi1RY1ljXy1RIiwibWVtYmV"
    "yc2hpcERpZ2VzdCI6IkZTSzI3SFBiUFV6WnJDTlphMmU1SG1uY2JOS0RRUTV2MnlPVGhJdGNfbzQiLCJ1c2VyIjoiYnE3S"
    "XFkVWVaQ0pDQlN1UWVFczdvQSIsImlzc3VlZEF0IjoxNzAwMDAwMDAwMDAwLCJleHBpcmVzQXQiOjE3MDAwMDAwMzAwMDB"
    "9.UM3Px3RqnZGEu2rIL6hskndVAiZGqvBjH8Oguo7i4yI"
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
            user_id="user_7", user_name="Ada", learning_container_ids=["container-1"]
        )
        self.assertEqual(uuid.UUID(minted.trajectory_id).version, 4)
        self.assertEqual(
            body(fake.calls[0]),
            {
                "trajectoryId": minted.trajectory_id,
                "endUserId": "user_7",
                "appUserName": "Ada",
                "learningContainerIds": ["container-1"],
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
                with patch("learning_sdk._ops.time") as clock:
                    clock.time.side_effect = [100, 101]
                    first = capture.create_token(user_id="u")
                    closed.add(first.trajectory_id)
                    rotated = capture.create_token(user_id="u", resume=first.token)
                self.assertNotEqual(rotated.trajectory_id, first.trajectory_id)
                payload = decode_capture_token(rotated.token)
                assert payload is not None
                self.assertEqual(payload.issued_at, 101_000)
                self.assertEqual(len(fake.paths()), 3)

    def test_binds_resume_and_setup_outcome_to_the_same_test_and_container_set(self) -> None:
        fake = joins()
        fake.routes["POST /api/trajectories/setup-events"] = reply(200, {"proofId": PROOF_ID})
        with fake.sync() as sdk:
            capture = sdk.capture
            seed = capture.create_token(
                user_id="u", learning_container_ids=["z", "a", "z"], setup_test_id=TEST_ID
            )
            self.assertEqual(body(fake.calls[0])["learningContainerIds"], ["a", "z"])
            self.assertEqual(body(fake.calls[0])["setupTestId"], TEST_ID)
            continued = capture.create_token(
                user_id="u",
                learning_container_ids=["a", "z"],
                setup_test_id=TEST_ID,
                resume=seed.token,
            )
            self.assertEqual(continued.trajectory_id, seed.trajectory_id)
            removed_grant = capture.create_token(
                user_id="u", setup_test_id=TEST_ID, resume=continued.token
            )
            self.assertNotEqual(removed_grant.trajectory_id, seed.trajectory_id)
            self.assertNotIn("learningContainerIds", body(fake.calls[-1]))
            ordinary = capture.create_token(user_id="u", resume=removed_grant.token)
            self.assertNotEqual(ordinary.trajectory_id, removed_grant.trajectory_id)
            self.assertNotIn("setupTestId", body(fake.calls[-1]))
            for capture_token, user_id in ((ordinary.token, "u"), (seed.token, "other")):
                with self.assertRaises(LearningError) as caught:
                    capture.create_setup_outcome(
                        user_id=user_id,
                        capture_token=capture_token,
                        event_name="booking.saved",
                        fields={"count": 1},
                    )
                self.assertEqual(caught.exception.code, "FORBIDDEN")
            with self.assertRaises(LearningError) as caught:
                capture.create_setup_outcome(
                    user_id="u",
                    capture_token=seed.token,
                    event_name="booking.saved",
                    fields={"count": float("inf")},
                )
            self.assertEqual(caught.exception.code, "INVALID_ARGUMENT")
            self.assertEqual(fake.paths().count("POST /api/trajectories/setup-events"), 0)
            result = capture.create_setup_outcome(
                user_id="u",
                capture_token=seed.token,
                event_name="booking.saved",
                fields={"count": 1, "status": "confirmed"},
            )
            self.assertEqual(result.event_name, "booking.saved")
            self.assertEqual(
                result.value,
                {
                    "count": 1,
                    "status": "confirmed",
                    "learningSetupProofId": PROOF_ID,
                },
            )
            self.assertEqual(
                body(fake.calls[-1]),
                {
                    "trajectoryId": seed.trajectory_id,
                    "endUserId": "u",
                    "eventName": "booking.saved",
                    "fields": {"count": 1, "status": "confirmed"},
                },
            )

    def test_reads_only_a_saved_setup_event(self) -> None:
        event = {
            "eventId": "13",
            "trajectoryId": "t1",
            "position": "2",
            "persistedAt": "2026-12-13T00:00:00.000Z",
            "event": {"type": "CUSTOM", "name": "booking.saved", "value": {"count": 1}},
        }
        path = f"GET {ROOT}/trajectory-setup-tests/{TEST_ID}"
        fake = Fake({path: reply(200, {"record": None})})
        with fake.sync(
            api_key=None, access_token="account", organization_id="org_1", project_id="42"
        ) as sdk:
            self.assertIsNone(sdk.trajectories.get_setup_event(TEST_ID, event_name="booking.saved"))
            fake.routes[path] = reply(200, {"record": event})
            saved = sdk.trajectories.get_setup_event(TEST_ID, event_name="booking.saved")
            assert saved is not None
            self.assertEqual(saved.event["value"], {"count": 1})
            self.assertEqual(fake.calls[-1].url.params["eventName"], "booking.saved")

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
        fake = joins()
        with fake.sync() as sdk:
            for user_id in ("", " ", " u", "u ", "u\ufeff", "😀" * 513):
                with self.subTest(user_id=user_id[:10]), self.assertRaises(LearningError) as caught:
                    sdk.capture.create_token(user_id=user_id)
                self.assertEqual(caught.exception.code, "INVALID_ARGUMENT")
            for user_name in ("", " ", "😀" * 128):
                with (
                    self.subTest(user_name=user_name[:10]),
                    self.assertRaises(LearningError) as caught,
                ):
                    sdk.capture.create_token(user_id="u", user_name=user_name)
                self.assertEqual(caught.exception.code, "INVALID_ARGUMENT")
        self.assertEqual(fake.calls, [])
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
                setup_test_digest="9iIqEQbu_k9rJTAqnZY8-roUvt_vrMLDEZZ-QcYc_-Q",
                membership_digest="FSK27HPbPUzZrCNZa2e5HmncbNKDQQ5v2yOThItc_o4",
                user=signer.user_digest("user-1"),
                issued_at=1700000000000,
                expires_at=1700000030000,
            )
        )
        self.assertEqual(token, VECTOR)
        self.assertIsNotNone(signer.verify(VECTOR, "user-1"))
        self.assertIsNone(signer.verify(VECTOR, "user-2"))
        self.assertIsNone(CaptureTokenSigner("other").verify(VECTOR, "user-1"))
