import re
import unittest
import warnings
from importlib.metadata import version

import httpx
from fake import ROOT, Fake, reply

from learning_sdk import (
    LEARNING_ERROR_CODES,
    MANAGED_API_URL,
    LearningError,
    LearningSdk,
)

# The X-Learning-SDK format Intelligence accepts (app-api learning-client-headers.ts).
SDK_HEADER = re.compile(
    r"(learning-sdk-js|learning-sdk-py)/(\d{1,6}\.\d{1,6}\.\d{1,6}[0-9A-Za-z.+-]{0,40})"
)


class ConfigTest(unittest.TestCase):
    def test_needs_exactly_one_credential(self) -> None:
        for options in ({}, {"api_key": "k", "access_token": "t"}):
            with self.assertRaises(LearningError) as caught:
                LearningSdk(**options)
            self.assertEqual(caught.exception.code, "INVALID_CONFIG")

    def test_access_token_needs_the_project(self) -> None:
        with self.assertRaises(LearningError) as caught:
            LearningSdk(access_token="t")
        self.assertEqual(caught.exception.code, "INVALID_CONFIG")
        with self.assertRaises(LearningError):
            LearningSdk(api_key="k", organization_id="o")

    def test_refuses_unsafe_urls_and_keys(self) -> None:
        for options in (
            {"api_url": "http://example.com", "ws_url": "wss://example.com"},
            {"api_url": "https://user:pw@example.com", "ws_url": "wss://example.com"},
            {"api_url": "https://example.com?x=1", "ws_url": "wss://example.com"},
            {"api_url": "https://example.com", "ws_url": "ws://example.com"},
        ):
            with self.assertRaises(LearningError) as caught:
                LearningSdk(api_key="k", **options)
            self.assertEqual(caught.exception.code, "INVALID_CONFIG")
        for key in ("", "has space", "line\nbreak"):
            with self.assertRaises(LearningError):
                LearningSdk(api_key=key)
        with self.assertRaises(LearningError):
            LearningSdk(api_key="k", timeout=0)

    def test_allows_loopback_http(self) -> None:
        LearningSdk(
            api_key="k", api_url="http://localhost:4000", ws_url="ws://127.0.0.1:4001"
        ).close()

    def test_warns_when_only_one_url_is_set(self) -> None:
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            LearningSdk(api_key="k", api_url="https://intelligence.example").close()
        self.assertEqual(len(caught), 1)

    def test_defaults_to_managed_intelligence_and_looks_up_the_project_once(self) -> None:
        fake = Fake(
            {f"GET {ROOT}/learning/workflows": reply(200, {"items": [], "nextCursor": None})}
        )
        with fake.sync() as learning:
            learning.workflows.list()
            learning.workflows.list()
        self.assertEqual(
            fake.paths(),
            [
                "GET /api/v2/runtime/project",
                f"GET {ROOT}/learning/workflows",
                f"GET {ROOT}/learning/workflows",
            ],
        )
        self.assertEqual(f"https://{fake.calls[0].url.host}", MANAGED_API_URL)
        self.assertEqual(fake.calls[0].headers["authorization"], "Bearer key")

    def test_names_the_sdk_and_its_version_on_every_request(self) -> None:
        empty = reply(200, {"items": [], "nextCursor": None})
        fake = Fake({f"GET {ROOT}/learning/workflows": empty})
        with fake.sync() as learning:
            learning.workflows.list()
        self.assertEqual(len(fake.calls), 2)
        for call in fake.calls:
            header = call.headers["x-learning-sdk"]
            self.assertEqual(header, f"learning-sdk-py/{version('learning-sdk')}")
            self.assertRegex(header, SDK_HEADER)
            self.assertLessEqual(len(header), 128)

    def test_retries_a_failed_project_lookup(self) -> None:
        answers = iter([reply(503), reply(200, {"organizationId": "org_1", "projectId": "42"})])
        fake = Fake(
            {
                "GET /api/v2/runtime/project": lambda _request: next(answers),
                f"GET {ROOT}/learning/workflows": reply(200, {"items": [], "nextCursor": None}),
            }
        )
        learning = fake.sync()
        with self.assertRaises(LearningError) as caught:
            learning.workflows.list()
        self.assertEqual(caught.exception.code, "SERVER_ERROR")
        learning.workflows.list()

    def test_a_named_project_skips_the_lookup(self) -> None:
        fake = Fake(
            {
                "GET /api/v2/organizations/o/projects/p/learning/workflows": reply(
                    200, {"items": [], "nextCursor": None}
                )
            }
        )
        fake.sync(
            access_token=lambda: "fresh", api_key=None, organization_id="o", project_id="p"
        ).workflows.list()
        self.assertEqual(len(fake.calls), 1)
        self.assertEqual(fake.calls[0].headers["authorization"], "Bearer fresh")

    def test_a_failing_token_function_is_unauthorized(self) -> None:
        def broken() -> str:
            raise RuntimeError("boom")

        learning = Fake().sync(
            api_key=None, access_token=broken, organization_id="o", project_id="p"
        )
        with self.assertRaises(LearningError) as caught:
            learning.workflows.get("w")
        self.assertEqual(caught.exception.code, "UNAUTHORIZED")

    def test_lists_its_error_codes(self) -> None:
        self.assertEqual(len(LEARNING_ERROR_CODES), 16)
        self.assertIn("TRAJECTORY_CLOSED", LEARNING_ERROR_CODES)
        self.assertNotIn("EVENTS_DROPPED", LEARNING_ERROR_CODES)


class ErrorTest(unittest.TestCase):
    def call(self, response: httpx.Response) -> LearningError:
        fake = Fake({f"GET {ROOT}/learning/workflows/w": response})
        with self.assertRaises(LearningError) as caught:
            fake.sync().workflows.get("w")
        return caught.exception

    def test_maps_statuses_and_server_codes(self) -> None:
        cases = [
            (reply(401), "UNAUTHORIZED", False),
            (reply(403, {"code": "PROJECT_LICENSE_REQUIRED"}), "NOT_ENTITLED", False),
            (reply(404), "NOT_FOUND", False),
            (
                reply(409, {"code": "IDEMPOTENCY_KEY_CONFLICT", "retryable": True}),
                "IDEMPOTENCY_CONFLICT",
                False,
            ),
            (
                reply(409, {"error": {"code": "TRAJECTORY_NOT_SEALED"}}),
                "TRAJECTORY_NOT_SEALED",
                True,
            ),
            (reply(409, {"code": "TRAJECTORY_CLOSED"}), "TRAJECTORY_CLOSED", False),
            (reply(413, {"code": "TRAJECTORY_ATIF_TOO_LARGE"}), "TRAJECTORY_TOO_LARGE", False),
            (reply(422, {"code": "VALIDATION_ERROR"}), "INVALID_ARGUMENT", False),
            (reply(429), "RATE_LIMITED", True),
            (reply(500, {"code": "lowercase is dropped"}), "SERVER_ERROR", True),
        ]
        for response, code, retryable in cases:
            with self.subTest(code=code):
                error = self.call(response)
                self.assertEqual(error.code, code)
                self.assertEqual(error.retryable, retryable)
                self.assertEqual(error.status, response.status_code)

    def test_keeps_the_request_id_and_never_the_body(self) -> None:
        error = self.call(
            reply(500, {"code": "BOOM", "message": "secret detail"}, **{"x-request-id": "req_1"})
        )
        self.assertEqual(error.request_id, "req_1")
        self.assertEqual(error.server_code, "BOOM")
        self.assertNotIn("secret", str(error))

    def test_refuses_redirects_empty_and_oversized_replies(self) -> None:
        self.assertEqual(
            self.call(reply(302, None, location="https://elsewhere")).code, "INVALID_RESPONSE"
        )
        empty = self.call(httpx.Response(200))
        self.assertEqual((empty.code, empty.retryable), ("INVALID_RESPONSE", True))
        big = self.call(httpx.Response(200, content=b"[" + b"0," * 600_000 + b"0]"))
        self.assertEqual((big.code, big.retryable), ("INVALID_RESPONSE", False))
        self.assertEqual(self.call(reply(200, {"workflowId": "w"})).code, "INVALID_RESPONSE")

    def test_maps_transport_failures(self) -> None:
        def timeout(request: httpx.Request) -> httpx.Response:
            raise httpx.ReadTimeout("slow", request=request)

        def down(request: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("down", request=request)

        self.assertEqual(self.call(timeout).code, "TIMEOUT")  # type: ignore[arg-type]
        error = self.call(down)  # type: ignore[arg-type]
        self.assertEqual((error.code, error.retryable), ("NETWORK_ERROR", True))
