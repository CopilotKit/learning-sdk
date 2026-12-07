import time
import unittest
import uuid
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler
from typing import Any

from fake_intelligence import FakeIntelligence, Reply, json_reply
from learning_sdk import LearningError, TrajectoryGrantIssuer

TRAJECTORY_ID = "92f19764-39bd-490a-81b9-93ef810a7012"
API_KEY = "test-project-credential"
GATEWAY = "wss://realtime.example/client"


class GrantIssuerTest(unittest.TestCase):
    def serve(self, reply: Reply) -> tuple[FakeIntelligence, TrajectoryGrantIssuer]:
        fake = FakeIntelligence(reply)
        self.addCleanup(fake.close)
        issuer = TrajectoryGrantIssuer(
            app_api_url=fake.url + "/", gateway_url=GATEWAY, api_key=API_KEY, timeout=2
        )
        return fake, issuer

    def assert_grant_error(
        self, status: int, code: str, call: Callable[[], Any]
    ) -> None:
        with self.assertRaises(LearningError) as caught:
            call()
        self.assertEqual(
            (caught.exception.status, caught.exception.code), (status, code)
        )
        self.assertNotIn(API_KEY, str(caught.exception))

    def test_sends_the_project_credential_and_verified_identity(self) -> None:
        fake, issuer = self.serve(
            json_reply(
                200,
                {
                    "trajectoryId": TRAJECTORY_ID,
                    "joinToken": "single-use",
                    "realtime": {"clientUrl": "wss://other.example"},
                },
            )
        )
        grant = issuer.issue(
            trajectory_id=TRAJECTORY_ID,
            end_user_id="verified-user",
            app_user_name="Casey",
            learning_container_ids=["support-team"],
        )
        self.assertEqual(
            grant,
            {
                "joinToken": "single-use",
                "realtime": {
                    "clientUrl": GATEWAY,
                    "topic": f"trajectory:{TRAJECTORY_ID}",
                },
            },
        )
        [request] = fake.requests
        self.assertEqual(request["path"], "/api/trajectories/join")
        self.assertEqual(request["headers"]["Authorization"], f"Bearer {API_KEY}")
        self.assertEqual(
            request["body"],
            {
                "trajectoryId": TRAJECTORY_ID,
                "endUserId": "verified-user",
                "appUserName": "Casey",
                "learningContainerIds": ["support-team"],
            },
        )

    def test_maps_upstream_denials_without_exposing_the_body(self) -> None:
        cases = [
            (409, "TRAJECTORY_CLOSED", "TRAJECTORY_CLOSED"),
            (409, "TRAJECTORY_APP_USER_CONFLICT", "TRAJECTORY_APP_USER_CONFLICT"),
            (409, "SOME_OTHER_CONFLICT", "CONNECTION_FAILED"),
            (503, "TRAJECTORIES_ENTITLEMENT_UNAVAILABLE", "ENTITLEMENT_UNAVAILABLE"),
            (403, "TRAJECTORIES_NOT_ENABLED", "TRAJECTORIES_NOT_ENABLED"),
            (503, "MARKETPLACE_LICENSE_REQUIRED", "MARKETPLACE_LICENSE_REQUIRED"),
            # The contract documents the license denial as 503, not 403.
            (403, "MARKETPLACE_LICENSE_REQUIRED", "CONNECTION_FAILED"),
            (429, "ANYTHING", "RATE_LIMIT_EXCEEDED"),
            (500, "INTERNAL", "CONNECTION_FAILED"),
        ]
        for status, upstream, code in cases:
            with self.subTest(status=status, upstream=upstream):
                _, issuer = self.serve(
                    json_reply(
                        status, {"error": {"code": upstream, "message": API_KEY}}
                    )
                )
                self.assert_grant_error(
                    status,
                    code,
                    lambda: issuer.issue(
                        trajectory_id=TRAJECTORY_ID, end_user_id="user"
                    ),
                )

    def test_refuses_a_grant_for_another_trajectory(self) -> None:
        _, issuer = self.serve(
            json_reply(
                200, {"trajectoryId": str(uuid.uuid4()), "joinToken": "other-token"}
            )
        )
        self.assert_grant_error(
            502,
            "INVALID_GRANT",
            lambda: issuer.issue(trajectory_id=TRAJECTORY_ID, end_user_id="u"),
        )

    def test_refuses_an_oversized_grant_body(self) -> None:
        _, issuer = self.serve(
            json_reply(200, {"trajectoryId": TRAJECTORY_ID, "joinToken": "x" * 9000})
        )
        self.assert_grant_error(
            502,
            "INVALID_GRANT",
            lambda: issuer.issue(trajectory_id=TRAJECTORY_ID, end_user_id="u"),
        )

    def test_refuses_a_redirect(self) -> None:
        def redirect(handler: BaseHTTPRequestHandler) -> None:
            handler.send_response(307)
            handler.send_header(
                "Location", "https://elsewhere.example/api/trajectories/join"
            )
            handler.send_header("Content-Length", "0")
            handler.end_headers()

        fake, issuer = self.serve(redirect)
        self.assert_grant_error(
            503,
            "CONNECTION_FAILED",
            lambda: issuer.issue(trajectory_id=TRAJECTORY_ID, end_user_id="u"),
        )
        self.assertEqual(len(fake.requests), 1)

    def test_times_out_as_a_connection_failure(self) -> None:
        def stall(handler: BaseHTTPRequestHandler) -> None:
            time.sleep(1)

        fake = FakeIntelligence(stall)
        self.addCleanup(fake.close)
        issuer = TrajectoryGrantIssuer(
            app_api_url=fake.url, gateway_url=GATEWAY, api_key=API_KEY, timeout=0.2
        )
        self.assert_grant_error(
            503,
            "CONNECTION_FAILED",
            lambda: issuer.issue(trajectory_id=TRAJECTORY_ID, end_user_id="u"),
        )

    def test_refuses_a_missing_identity_before_contacting_intelligence(self) -> None:
        fake, issuer = self.serve(json_reply(200, {}))
        cases: list[dict[str, Any]] = [
            {"trajectory_id": TRAJECTORY_ID, "end_user_id": "  "},
            {"trajectory_id": TRAJECTORY_ID, "end_user_id": ""},
            {"trajectory_id": "", "end_user_id": "u"},
        ]
        for case in cases:
            with self.subTest(case=case):
                self.assert_grant_error(
                    400, "VALIDATION_ERROR", lambda: issuer.issue(**case)
                )
        self.assertEqual(fake.requests, [])

    def test_the_server_owns_field_validation(self) -> None:
        _, issuer = self.serve(
            json_reply(400, {"code": "VALIDATION_ERROR", "detail": API_KEY})
        )
        self.assert_grant_error(
            400,
            "VALIDATION_ERROR",
            lambda: issuer.issue(trajectory_id="not-a-uuid", end_user_id="u"),
        )

    def test_asks_a_token_provider_on_every_request(self) -> None:
        tokens = iter(["first", "second"])
        fake = FakeIntelligence(
            json_reply(200, {"trajectoryId": TRAJECTORY_ID, "joinToken": "t"})
        )
        self.addCleanup(fake.close)
        issuer = TrajectoryGrantIssuer(
            app_api_url=fake.url,
            gateway_url=GATEWAY,
            api_key=lambda: next(tokens),
        )
        for _ in range(2):
            issuer.issue(trajectory_id=TRAJECTORY_ID, end_user_id="u")
        self.assertEqual(
            [r["headers"]["Authorization"] for r in fake.requests],
            ["Bearer first", "Bearer second"],
        )
        with self.assertRaises(LearningError) as caught:
            issuer.issue(trajectory_id=TRAJECTORY_ID, end_user_id="u")
        self.assertEqual(caught.exception.code, "CREDENTIAL_UNAVAILABLE")
        self.assertEqual(len(fake.requests), 2)

    def test_refuses_unsafe_configuration(self) -> None:
        configs = [
            {"app_api_url": "bad private configuration"},
            {"app_api_url": "http://app.example"},
            {"app_api_url": "https://user:secret@app.example"},
            {"app_api_url": "https://app.example?key=1"},
            {"gateway_url": "ws://realtime.example/client"},
            {"gateway_url": "https://realtime.example/client"},
            {"api_key": "   "},
            {"timeout": 0},
        ]
        base: dict[str, Any] = {
            "app_api_url": "https://app.example",
            "gateway_url": GATEWAY,
            "api_key": API_KEY,
        }
        for config in configs:
            with self.subTest(config=config):
                self.assert_grant_error(
                    500,
                    "INVALID_CONFIG",
                    lambda: TrajectoryGrantIssuer(**{**base, **config}),
                )

    def test_allows_loopback_development_endpoints(self) -> None:
        TrajectoryGrantIssuer(
            app_api_url="http://localhost:4000",
            gateway_url="ws://[::1]:4001/client",
            api_key=API_KEY,
        )


if __name__ == "__main__":
    unittest.main()
