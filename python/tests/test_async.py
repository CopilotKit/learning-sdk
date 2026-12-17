import unittest

import httpx
from fake import ROOT, Fake, body, reply
from learning_sdk import AsyncPage, LearningError

WORKFLOWS = f"{ROOT}/learning/workflows"


def workflow(workflow_id: str) -> dict:
    return {"workflowId": workflow_id, "version": 1, "acceptance": "accepted"}


def two_pages(request: httpx.Request) -> httpx.Response:
    if request.url.params.get("cursor") is None:
        return reply(200, {"items": [workflow("w1")], "nextCursor": "c1"})
    return reply(200, {"items": [workflow("w2")], "nextCursor": None})


class AsyncClientTest(unittest.IsolatedAsyncioTestCase):
    async def test_awaits_one_page_or_iterates_all(self) -> None:
        fake = Fake({f"GET {WORKFLOWS}": two_pages})
        async with fake.async_() as learning:
            page = await learning.workflows.list()
            self.assertIsInstance(page, AsyncPage)
            self.assertEqual([item.workflow_id for item in page.items], ["w1"])
            self.assertEqual(page.next_cursor, "c1")
            self.assertEqual(
                [item.workflow_id async for item in learning.workflows.list()], ["w1", "w2"]
            )
            self.assertEqual([item.workflow_id async for item in page], ["w1", "w2"])

    async def test_mints_capture_tokens(self) -> None:
        def join(request: httpx.Request) -> httpx.Response:
            trajectory_id = body(request)["trajectoryId"]
            return reply(200, {"trajectoryId": trajectory_id, "joinToken": "j"})

        fake = Fake({"POST /api/trajectories/join": join})
        async with fake.async_() as learning:
            first = await learning.capture.create_token(user_id="u")
            again = await learning.capture.create_token(user_id="u", resume=first.token)
        self.assertEqual(again.trajectory_id, first.trajectory_id)
        self.assertEqual(
            [body(call) for call in fake.calls],
            [{"trajectoryId": first.trajectory_id, "endUserId": "u"}] * 2,
        )

    async def test_accepts_an_async_token_function(self) -> None:
        async def token() -> str:
            return "fresh"

        fake = Fake(
            {
                "GET /api/v2/organizations/o/projects/p/learning/workflows/w1": reply(
                    200, workflow("w1")
                )
            }
        )
        learning = fake.async_(
            api_key=None, access_token=token, organization_id="o", project_id="p"
        )
        self.assertEqual((await learning.workflows.get("w1")).workflow_id, "w1")
        self.assertEqual(fake.calls[0].headers["authorization"], "Bearer fresh")

    async def test_raises_learning_errors(self) -> None:
        fake = Fake({f"GET {WORKFLOWS}/w1": reply(429, {"code": "RATE_LIMITED"})})
        with self.assertRaises(LearningError) as caught:
            await fake.async_().workflows.get("w1")
        self.assertEqual(
            (caught.exception.code, caught.exception.retryable), ("RATE_LIMITED", True)
        )
