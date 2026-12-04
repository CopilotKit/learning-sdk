import json
import threading
import time
import unittest
import uuid
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from learning_sdk import TrajectoryGrantError, TrajectoryGrantIssuer

TRAJECTORY_ID = "92f19764-39bd-490a-81b9-93ef810a7012"
API_KEY = "test-project-credential"
GATEWAY = "wss://realtime.example/client"

Reply = Callable[[BaseHTTPRequestHandler], None]


def json_reply(status: int, body: Any) -> Reply:
    def reply(handler: BaseHTTPRequestHandler) -> None:
        data = json.dumps(body).encode()
        handler.send_response(status)
        handler.send_header("Content-Type", "application/json")
        handler.send_header("Content-Length", str(len(data)))
        handler.end_headers()
        handler.wfile.write(data)

    return reply


class FakeIntelligence:
    """A loopback HTTP server, so that the tests drive the real urllib transport."""

    def __init__(self, reply: Reply) -> None:
        self.reply = reply
        self.requests: list[dict[str, Any]] = []
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                fake.requests.append(
                    {
                        "path": self.path,
                        "headers": dict(self.headers),
                        "body": json.loads(self.rfile.read(length)),
                    }
                )
                fake.reply(self)

            def log_message(self, *args: Any) -> None:
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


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
        with self.assertRaises(TrajectoryGrantError) as caught:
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
                    "joinToken": "  single-use  ",
                    "realtime": {"clientUrl": "wss://other.example"},
                },
            )
        )
        grant = issuer.issue(
            trajectory_id=TRAJECTORY_ID,
            app_user_id=" verified-user ",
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
                "appUserId": "verified-user",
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
            (403, "MARKETPLACE_LICENSE_REQUIRED", "MARKETPLACE_LICENSE_REQUIRED"),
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
                        trajectory_id=TRAJECTORY_ID, app_user_id="user"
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
            lambda: issuer.issue(trajectory_id=TRAJECTORY_ID, app_user_id="u"),
        )

    def test_refuses_an_oversized_grant_body(self) -> None:
        _, issuer = self.serve(
            json_reply(200, {"trajectoryId": TRAJECTORY_ID, "joinToken": "x" * 9000})
        )
        self.assert_grant_error(
            502,
            "INVALID_GRANT",
            lambda: issuer.issue(trajectory_id=TRAJECTORY_ID, app_user_id="u"),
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
            lambda: issuer.issue(trajectory_id=TRAJECTORY_ID, app_user_id="u"),
        )
        self.assertEqual(len(fake.requests), 1)

    def test_times_out_as_a_connection_failure(self) -> None:
        def stall(handler: BaseHTTPRequestHandler) -> None:
            time.sleep(1)

        _, issuer = self.serve(stall)
        issuer._timeout = 0.2
        self.assert_grant_error(
            503,
            "CONNECTION_FAILED",
            lambda: issuer.issue(trajectory_id=TRAJECTORY_ID, app_user_id="u"),
        )

    def test_refuses_invalid_identity_before_contacting_intelligence(self) -> None:
        fake, issuer = self.serve(json_reply(200, {}))
        cases: list[dict[str, Any]] = [
            {"trajectory_id": TRAJECTORY_ID, "app_user_id": "  "},
            {"trajectory_id": TRAJECTORY_ID, "app_user_id": "u" * 256},
            {"trajectory_id": TRAJECTORY_ID + "\n", "app_user_id": "u"},
            {"trajectory_id": "not-a-uuid", "app_user_id": "u"},
            {"trajectory_id": TRAJECTORY_ID, "app_user_id": "u", "app_user_name": ""},
            {
                "trajectory_id": TRAJECTORY_ID,
                "app_user_id": "u",
                "learning_container_ids": "team",
            },
            {
                "trajectory_id": TRAJECTORY_ID,
                "app_user_id": "u",
                "learning_container_ids": ["Team"],
            },
            {
                "trajectory_id": TRAJECTORY_ID,
                "app_user_id": "u",
                "learning_container_ids": ["a"] * 101,
            },
        ]
        for case in cases:
            with self.subTest(case=case):
                self.assert_grant_error(
                    400, "VALIDATION_ERROR", lambda: issuer.issue(**case)
                )
        self.assertEqual(fake.requests, [])

    def test_refuses_unsafe_configuration(self) -> None:
        configs = [
            {"app_api_url": "bad private configuration"},
            {"app_api_url": "http://app.example"},
            {"app_api_url": "https://user:secret@app.example"},
            {"app_api_url": "https://app.example?key=1"},
            {"gateway_url": "ws://realtime.example/client"},
            {"gateway_url": "https://realtime.example/client"},
            {"api_key": "   "},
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
                    "INVALID_CAPTURE_CONFIG",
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
