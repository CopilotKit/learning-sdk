import unittest
from datetime import datetime, timezone

import httpx
from fake import ROOT, Fake, reply
from learning_sdk import LearningError, Page, RevisionRef

WORKFLOWS = f"{ROOT}/learning/workflows"
WORKFLOW = {
    "workflowId": "w1",
    "version": 2,
    "acceptance": "accepted",
    "name": "Refund",
    "humanDecisions": ["approve"],
}


def pages(key: str, *items: list[dict]) -> httpx.Response | object:
    """Answers page N for cursor ``cN``, and the first page without a cursor."""

    def route(request: httpx.Request) -> httpx.Response:
        cursor = request.url.params.get("cursor")
        index = 0 if cursor is None else int(cursor[1:])
        following = f"c{index + 1}" if index + 1 < len(items) else None
        return reply(200, {key: items[index], "nextCursor": following})

    return route


class WorkflowsTest(unittest.TestCase):
    def test_reads_workflows_and_their_evidence(self) -> None:
        fake = Fake(
            {
                f"GET {WORKFLOWS}": reply(200, {"items": [WORKFLOW], "nextCursor": None}),
                f"GET {WORKFLOWS}/w1": reply(200, WORKFLOW),
                f"GET {WORKFLOWS}/w1/occurrences": reply(
                    200,
                    {
                        "items": [
                            {"occurrenceId": "o1", "workflowId": "w1", "completion": "completed"}
                        ],
                        "nextCursor": None,
                    },
                ),
                f"GET {WORKFLOWS}/w1/evidence": reply(
                    200,
                    {
                        "citations": [{"eventId": "e1", "kind": "contrary"}],
                        "nextCursor": None,
                        "source": {"sourceId": "s", "trajectoryId": "t", "revisionId": "r"},
                    },
                ),
                f"GET {WORKFLOWS}/w1/metrics": reply(
                    200,
                    {
                        "total": 4,
                        "completionRate": 0.5,
                        "correctionRate": None,
                        "buckets": [{"start": "2026-01-01", "total": 4}],
                    },
                ),
            }
        )
        workflows = fake.sync().workflows
        self.assertEqual(workflows.list().items[0].human_decisions, ["approve"])
        self.assertEqual(workflows.get("w1").name, "Refund")
        self.assertEqual(workflows.list_attempts("w1").items[0].completion, "completed")
        citations = workflows.list_citations("w1")
        self.assertEqual(citations.items[0].kind, "contrary")
        self.assertEqual(
            citations.source, RevisionRef(source_id="s", trajectory_id="t", revision_id="r")
        )
        metrics = workflows.get_metrics(
            "w1",
            start=datetime(2026, 1, 1, tzinfo=timezone.utc),
            end="2026-01-08T00:00:00Z",
            bucket="day",
        )
        self.assertEqual((metrics.total, metrics.correction_rate), (4, None))
        assert metrics.buckets is not None
        self.assertEqual(metrics.buckets[0].total, 4)
        self.assertEqual(
            dict(fake.calls[-1].url.params),
            {
                "start": "2026-01-01T00:00:00.000Z",
                "end": "2026-01-08T00:00:00.000Z",
                "bucket": "day",
            },
        )
        with self.assertRaises(LearningError) as caught:
            workflows.get_metrics("w1", start="yesterday")
        self.assertEqual(caught.exception.code, "INVALID_ARGUMENT")

    def test_lists_insights_with_the_same_filter_on_every_page(self) -> None:
        fake = Fake(
            {
                f"GET {ROOT}/learning/insights": pages(
                    "items",
                    [{"insightId": "i1", "finding": "a"}],
                    [{"insightId": "i2", "finding": "b", "workflowId": "w1"}],
                )
            }
        )
        insights = list(fake.sync().insights.list(workflow_id="w1", limit=1))
        self.assertEqual([insight.insight_id for insight in insights], ["i1", "i2"])
        self.assertIsNone(insights[0].workflow_id)
        self.assertEqual([call.url.params["workflowId"] for call in fake.calls[1:]], ["w1", "w1"])
        self.assertEqual([call.url.params["limit"] for call in fake.calls[1:]], ["1", "1"])

    def test_reads_skills_and_checkpoints(self) -> None:
        fake = Fake(
            {
                f"GET {WORKFLOWS}/w1/skill": reply(
                    200,
                    {
                        "workflowId": "w1",
                        "version": 3,
                        "files": {"SKILL.md": "# Refund"},
                        "filesDigest": "d" * 64,
                    },
                ),
                f"GET {WORKFLOWS}/w1/checkpoints/3": reply(
                    200,
                    {
                        "workflowId": "w1",
                        "version": 3,
                        "files": {},
                        "filesDigest": "d" * 64,
                        "reviewerId": "acct",
                    },
                ),
            }
        )
        skills = fake.sync().skills
        self.assertEqual(skills.get_draft("w1").files["SKILL.md"], "# Refund")
        self.assertEqual(
            skills.get_checkpoint("w1", version=3, files_digest="d" * 64).reviewer_id, "acct"
        )
        self.assertEqual(fake.calls[-1].url.params["filesDigest"], "d" * 64)
        with self.assertRaises(LearningError):
            skills.get_checkpoint("w1", version=-1, files_digest="d" * 64)


class PaginationTest(unittest.TestCase):
    def test_a_page_iterates_every_later_page(self) -> None:
        fake = Fake(
            {
                f"GET {WORKFLOWS}": pages(
                    "items",
                    [WORKFLOW],
                    [{**WORKFLOW, "workflowId": "w2"}],
                    [{**WORKFLOW, "workflowId": "w3"}],
                )
            }
        )
        page = fake.sync().workflows.list(limit=1)
        self.assertIsInstance(page, Page)
        self.assertEqual([item.workflow_id for item in page.items], ["w1"])
        self.assertEqual(page.next_cursor, "c1")
        self.assertEqual([item.workflow_id for item in page], ["w1", "w2", "w3"])

    def test_starts_from_a_cursor(self) -> None:
        fake = Fake(
            {f"GET {WORKFLOWS}": pages("items", [WORKFLOW], [{**WORKFLOW, "workflowId": "w2"}])}
        )
        self.assertEqual(fake.sync().workflows.list(cursor="c1").items[0].workflow_id, "w2")

    def test_refuses_a_repeating_cursor(self) -> None:
        fake = Fake({f"GET {WORKFLOWS}": reply(200, {"items": [WORKFLOW], "nextCursor": "same"})})
        with self.assertRaises(LearningError) as caught:
            list(fake.sync().workflows.list())
        self.assertEqual(caught.exception.code, "INVALID_RESPONSE")

    def test_requires_an_explicit_end_of_page(self) -> None:
        fake = Fake({f"GET {WORKFLOWS}": reply(200, {"items": [WORKFLOW]})})
        with self.assertRaises(LearningError) as caught:
            fake.sync().workflows.list()
        self.assertEqual(caught.exception.code, "INVALID_RESPONSE")

    def test_pins_the_graph_revision_from_the_first_page(self) -> None:
        def graph(request: httpx.Request) -> httpx.Response:
            cursor = request.url.params.get("cursor")
            return reply(
                200,
                {
                    "entries": [{"kind": "state", "stateKey": cursor or "first"}],
                    "nextCursor": None if cursor else "c1",
                    "revision": 9 if cursor is None else 10,
                },
            )

        fake = Fake({f"GET {ROOT}/learning/project-graph": graph})
        page = fake.sync().graph.list()
        self.assertEqual(page.revision, 9)
        self.assertEqual([entry.state_key for entry in page], ["first", "c1"])
        self.assertNotIn("revision", fake.calls[1].url.params)
        self.assertEqual(fake.calls[2].url.params["revision"], "9")


class TrajectoriesTest(unittest.TestCase):
    def test_lists_and_reads_trajectories_with_user_id(self) -> None:
        trajectory = {
            "trajectoryId": "t1",
            "endUserId": "user_7",
            "endUserName": "Ada",
            "eventCount": 5,
            "closure": {"closedAt": "2026-01-01T00:00:00Z", "reason": "explicit_finish"},
            "learning": {
                "outcome": "complete",
                "correction": "uncorrected",
                "workflows": [{"workflowId": "w1", "name": "Refund"}],
            },
        }
        fake = Fake(
            {
                f"GET {ROOT}/trajectories": reply(200, {"items": [trajectory], "nextCursor": None}),
                f"GET {ROOT}/trajectories/t1": lambda request: reply(
                    200,
                    {"bundles": [{"trajectory": {}, "receipt": {}}]}
                    if request.url.params.get("format") == "atif"
                    else trajectory,
                ),
            }
        )
        trajectories = fake.sync().trajectories
        listed = trajectories.list(closed=True, outcome="complete").items[0]
        self.assertEqual((listed.user_id, listed.user_name), ("user_7", "Ada"))
        self.assertEqual(dict(fake.calls[-1].url.params), {"closed": "true", "outcome": "complete"})
        got = trajectories.get("t1")
        assert got.closure is not None and got.learning is not None
        self.assertEqual(got.closure.reason, "explicit_finish")
        self.assertEqual(got.learning.workflows[0].workflow_id, "w1")
        self.assertIsNone(got.learning.evals)
        self.assertEqual(len(trajectories.get_atif("t1").bundles), 1)

    def test_walks_event_history_pinned_to_the_first_page(self) -> None:
        def events(request: httpx.Request) -> httpx.Response:
            cursor = request.url.params.get("cursor")
            if cursor is None:
                return reply(
                    200,
                    {
                        "records": [{"eventId": "e1"}],
                        "nextCursor": "c1",
                        "hasMore": True,
                        "throughCursor": "end",
                    },
                )
            return reply(
                200,
                {
                    "records": [{"eventId": "e2"}],
                    "nextCursor": "c2",
                    "hasMore": False,
                    "throughCursor": "end",
                },
            )

        fake = Fake({f"GET {ROOT}/trajectories/t1/events": events})
        trajectories = fake.sync().trajectories
        first = trajectories.list_events("t1", order="asc")
        found = [event.event_id for event in first]
        self.assertEqual(found, ["e1", "e2"])
        self.assertEqual(fake.calls[1].url.params["mode"], "history")
        self.assertNotIn("through", fake.calls[1].url.params)
        self.assertEqual(fake.calls[2].url.params["through"], "end")
        self.assertEqual(first.through_cursor, "end")
        remaining = trajectories.list_events(
            "t1", order="asc", through=first.through_cursor, cursor=first.next_cursor
        )
        self.assertEqual([event.event_id for event in remaining], ["e2"])
        self.assertEqual(fake.calls[-1].url.params["through"], "end")

    def test_refuses_an_atif_reply_without_bundles(self) -> None:
        fake = Fake({f"GET {ROOT}/trajectories/t1": reply(200, {"bundles": [{}]})})
        with self.assertRaises(LearningError) as caught:
            fake.sync().trajectories.get_atif("t1")
        self.assertEqual(caught.exception.code, "INVALID_RESPONSE")
