import unittest
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler
from urllib.parse import parse_qs, urlsplit

from fake_intelligence import FakeIntelligence, json_reply
from learning_sdk import LearningClient, LearningError, paginate

PROJECT = "/api/v2/organizations/org/projects/42"
LEARNING = f"{PROJECT}/learning"
LOCATOR = dict(sourceId="importer", trajectoryId="session:1", revisionId="revision-1")
WORKFLOW = dict(
    workflowId="checkout",
    version=3,
    acceptance="accepted",
    mergedInto=None,
    origin="discovered",
    name="Checkout",
    description="Buy the cart",
    outcome="Order placed",
    conditions=["cart not empty"],
    humanDecisions=[],
    source=LOCATOR,
)


class LearningReadsTest(unittest.TestCase):
    def setUp(self):
        self.server = FakeIntelligence(json_reply(200, {}))
        self.addCleanup(self.server.close)
        self.client = LearningClient(
            app_api_url=self.server.url,
            organization_id="org",
            project_id="42",
            api_key="test-token",
        )

    def paths(self):
        return [r["path"] for r in self.server.requests]

    def test_lists_and_reads_workflows(self):
        self.server.reply = json_reply(200, {"items": [WORKFLOW], "nextCursor": "w2"})
        page = self.client.list_workflows(cursor="w1", limit=1)
        self.assertEqual(page, {"items": [WORKFLOW], "nextCursor": "w2"})
        self.server.reply = json_reply(200, WORKFLOW)
        self.assertEqual(self.client.read_workflow("checkout"), WORKFLOW)
        self.server.reply = json_reply(
            200, {"acceptance": "merged", "mergedInto": "checkout", "version": 4}
        )
        self.assertEqual(self.client.read_workflow_acceptance("a/b")["version"], 4)
        self.assertEqual(
            self.paths(),
            [
                f"{LEARNING}/workflows?cursor=w1&limit=1",
                f"{LEARNING}/workflows/checkout",
                f"{LEARNING}/workflows/a%2Fb/acceptance",
            ],
        )
        first = self.server.requests[0]
        self.assertEqual(first["method"], "GET")
        self.assertEqual(first["headers"]["Authorization"], "Bearer test-token")

    def test_reads_occurrences_citations_and_insights(self):
        citation = dict(
            LOCATOR, kind="representative", eventId="e1", matchedWorkflowId="checkout"
        )
        self.server.reply = json_reply(200, {"items": [], "nextCursor": None})
        self.assertEqual(self.client.list_occurrences("checkout")["items"], [])
        self.server.reply = json_reply(
            200, {"source": LOCATOR, "citations": [citation], "nextCursor": "c2"}
        )
        # The wire names the page ``citations``. The SDK calls it ``items``.
        self.assertEqual(
            self.client.read_workflow_evidence("checkout", limit=5),
            {"source": LOCATOR, "items": [citation], "nextCursor": "c2"},
        )
        self.server.reply = json_reply(200, {"items": [], "nextCursor": None})
        self.client.list_insights("checkout")
        self.assertEqual(
            self.paths(),
            [
                f"{LEARNING}/workflows/checkout/occurrences",
                f"{LEARNING}/workflows/checkout/evidence?limit=5",
                f"{LEARNING}/workflows/checkout/insights",
            ],
        )

    def test_asks_for_daily_buckets_and_trajectory_filters(self):
        day = dict(
            start="2026-01-01T00:00:00.000Z",
            total=2,
            completionKnown=2,
            completed=1,
            completionUnknown=0,
            correctionKnown=2,
            corrected=0,
            correctionUnknown=0,
        )
        self.server.reply = json_reply(
            200, {**day, "completionRate": 0.5, "correctionRate": 0, "buckets": [day]}
        )
        got = self.client.read_metrics(
            "checkout",
            start="2026-01-01T00:00:00Z",
            end="2026-01-02T00:00:00Z",
            bucket="day",
        )
        self.assertEqual(got["buckets"], [day])
        summary = dict(
            trajectoryId="t1",
            endUserId="u",
            eventCount=1,
            learning=dict(workflows=[], outcome="complete", correction=None),
        )
        self.server.reply = json_reply(200, {"items": [summary], "nextCursor": None})
        page = self.client.list_trajectories(
            workflow_id="checkout",
            eval_suite_id="suite-1",
            outcome="incomplete",
            start=datetime(2026, 1, 1, tzinfo=timezone.utc),
            end="2026-02-01T00:00:00Z",
        )
        self.assertEqual(page["items"][0]["learning"]["outcome"], "complete")
        self.assertEqual(
            self.paths(),
            [
                f"{LEARNING}/workflows/checkout/metrics"
                "?start=2026-01-01T00%3A00%3A00.000Z&end=2026-01-02T00%3A00%3A00.000Z"
                "&bucket=day",
                f"{PROJECT}/trajectories?workflowId=checkout&evalSuiteId=suite-1"
                "&outcome=incomplete&start=2026-01-01T00%3A00%3A00.000Z"
                "&end=2026-02-01T00%3A00%3A00.000Z",
            ],
        )

    def test_reads_metrics_with_start_and_end(self):
        empty = dict(
            total=0,
            completionKnown=0,
            completed=0,
            completionUnknown=0,
            correctionKnown=0,
            corrected=0,
            correctionUnknown=0,
            completionRate=None,
            correctionRate=None,
        )
        self.server.reply = json_reply(200, empty)
        got = self.client.read_metrics(
            "checkout",
            start=datetime(2026, 1, 1, tzinfo=timezone.utc),
            end="2026-02-01T00:00:00Z",
        )
        self.assertEqual(got, empty)
        self.client.read_metrics("checkout")
        self.assertEqual(
            self.paths(),
            [
                f"{LEARNING}/workflows/checkout/metrics"
                "?start=2026-01-01T00%3A00%3A00.000Z&end=2026-02-01T00%3A00%3A00.000Z",
                f"{LEARNING}/workflows/checkout/metrics",
            ],
        )
        with self.assertRaisesRegex(LearningError, "^INVALID_REQUEST$"):
            self.client.read_metrics("checkout", start="yesterday")
        self.assertEqual(len(self.server.requests), 2)

    def test_reads_skill_draft_and_checkpoint(self):
        digest = "a" * 64
        draft = dict(
            workflowId="checkout",
            version=3,
            files={"SKILL.md": "#"},
            filesDigest=digest,
        )
        self.server.reply = json_reply(200, draft)
        self.assertEqual(self.client.read_skill_draft("checkout"), draft)
        self.server.reply = json_reply(200, dict(draft, reviewerId="user-1"))
        self.assertEqual(
            self.client.read_skill_checkpoint(
                "checkout", version=3, files_digest=digest
            )["reviewerId"],
            "user-1",
        )
        self.assertEqual(
            self.paths(),
            [
                f"{LEARNING}/workflows/checkout/skill",
                f"{LEARNING}/workflows/checkout/checkpoints/3?filesDigest={digest}",
            ],
        )
        with self.assertRaisesRegex(LearningError, "^INVALID_REQUEST$"):
            self.client.read_skill_checkpoint("c", version=-1, files_digest=digest)

    def test_reads_the_project_graph_by_revision(self):
        entry = dict(
            LOCATOR,
            shard=0,
            sourceEventIds=["e1"],
            kind="action",
            actionId="a1",
            action="click",
            outcome="confirmed",
            result="ok",
        )
        self.server.reply = json_reply(
            200, {"revision": 7, "entries": [entry], "nextCursor": "g2"}
        )
        first = self.client.read_project_graph(limit=1)
        self.assertEqual(first, {"revision": 7, "items": [entry], "nextCursor": "g2"})
        self.client.read_project_graph(revision=first["revision"], cursor="g2")
        self.assertEqual(
            self.paths(),
            [
                f"{LEARNING}/project-graph?limit=1",
                f"{LEARNING}/project-graph?revision=7&cursor=g2",
            ],
        )

    def test_reads_trajectories_and_their_events(self):
        tid = "3f2b8c1e-5d4a-4b7e-9c10-0a1b2c3d4e5f"
        summary = dict(
            trajectoryId=tid,
            projectId="42",
            endUserId="user-1",
            endUserName=None,
            createdAt="2026-01-01T00:00:00Z",
            firstEventAt=None,
            lastEventAt=None,
            closure=None,
            eventCount=0,
            droppedCount=0,
            rejectedCount=0,
        )
        record = dict(
            eventId="e1",
            trajectoryId=tid,
            position="p1",
            persistedAt="2026-01-01T00:00:00Z",
            event={"type": "CUSTOM"},
        )
        self.server.reply = json_reply(200, {"items": [summary], "nextCursor": None})
        self.assertEqual(
            self.client.list_trajectories(closed=True, search="user-1")["items"],
            [summary],
        )
        self.server.reply = json_reply(200, summary)
        self.assertEqual(self.client.read_trajectory(tid), summary)
        self.server.reply = json_reply(
            200,
            {
                "records": [record],
                "nextCursor": "n1",
                "throughCursor": "t1",
                "hasMore": True,
            },
        )
        self.assertEqual(
            self.client.list_trajectory_events(tid, order="desc", limit=1),
            {
                "items": [record],
                "nextCursor": "n1",
                "throughCursor": "t1",
                "hasMore": True,
            },
        )
        self.assertEqual(
            self.paths(),
            [
                f"{PROJECT}/trajectories?closed=true&search=user-1",
                f"{PROJECT}/trajectories/{tid}",
                f"{PROJECT}/trajectories/{tid}/events?order=desc&limit=1",
            ],
        )

    def test_refuses_malformed_replies_and_reports_the_servers_code(self):
        # A ``{data}`` envelope is gone from the v2 contract, so it is not unwrapped.
        self.server.reply = json_reply(200, {"data": {"items": [], "nextCursor": None}})
        with self.assertRaisesRegex(LearningError, "^INVALID_RESPONSE$"):
            self.client.list_workflows()
        self.server.reply = json_reply(
            200, {"revision": "7", "entries": [], "nextCursor": None}
        )
        with self.assertRaisesRegex(LearningError, "^INVALID_RESPONSE$"):
            self.client.read_project_graph()
        self.server.reply = json_reply(
            403, {"code": "LEARNING_NOT_ENABLED", "retryable": False}
        )
        with self.assertRaises(LearningError) as caught:
            self.client.read_workflow("w")
        error = caught.exception
        self.assertEqual(
            (error.code, error.status, error.server_code, error.retryable),
            ("REQUEST_REFUSED", 403, "LEARNING_NOT_ENABLED", False),
        )
        self.server.reply = json_reply(
            429, {"code": "RATE_LIMIT_EXCEEDED", "retryable": True}
        )
        with self.assertRaises(LearningError) as limited:
            self.client.read_workflow("w")
        self.assertTrue(limited.exception.retryable)
        with self.assertRaisesRegex(LearningError, "^INVALID_REQUEST$"):
            self.client.read_workflow("")

    def test_has_no_recording_reads(self):
        self.assertEqual(
            [name for name in dir(self.client) if "recording" in name.lower()], []
        )
        self.server.reply = json_reply(200, {"items": [], "nextCursor": None})
        self.client.list_workflows()
        self.client.list_trajectories()
        self.assertFalse(any("recording" in p for p in self.paths()))

    def test_asks_a_token_provider_on_every_request(self):
        tokens = iter(["a", "b"])
        self.server.reply = json_reply(200, {"items": [], "nextCursor": None})
        client = LearningClient(
            app_api_url=self.server.url,
            organization_id="org",
            project_id="42",
            api_key=lambda: next(tokens),
        )
        client.list_workflows()
        client.list_workflows()
        self.assertEqual(
            [r["headers"]["Authorization"] for r in self.server.requests],
            ["Bearer a", "Bearer b"],
        )
        with self.assertRaises(LearningError) as caught:
            client.list_workflows()
        self.assertEqual(caught.exception.code, "CREDENTIAL_UNAVAILABLE")
        with self.assertRaisesRegex(LearningError, "^INVALID_CONFIG$"):
            LearningClient(
                app_api_url=self.server.url,
                organization_id="org",
                project_id="proj",
                api_key="k",
            )


ATIF_BUNDLE = dict(
    trajectory=dict(
        schema_version="ATIF-v1.8",
        session_id="session-1",
        trajectory_id="document-1",
        agent=dict(name="agent", version="1"),
        steps=[dict(step_id=1, source="user", message="Hello")],
    ),
    receipt=dict(
        source=dict(kind="learning", id="t1", digest="abc", runId="run-1"),
        partial=False,
        gaps=[],
        steps=[dict(stepId=1, eventIds=["e1"])],
        omissions=[],
        evidence=[dict(eventId="e1", kind="user", position="0")],
    ),
    media={},
)


def _events_reply(ids, has_more):
    # The server keeps a cursor on the last history page and on every since page.
    records = [
        dict(eventId=i, trajectoryId="t1", position=i, persistedAt="x", event={})
        for i in ids
    ]
    return {
        "records": records,
        "nextCursor": f"after-{ids[-1] if ids else 'none'}",
        "throughCursor": "through-3",
        "hasMore": has_more,
    }


class TrajectoryEventPagingTest(unittest.TestCase):
    def serve(self, reply):
        server = FakeIntelligence(reply)
        self.addCleanup(server.close)
        return server, LearningClient(
            app_api_url=server.url,
            organization_id="org",
            project_id="42",
            api_key="k",
        )

    def test_ends_a_history_walk_and_keeps_the_cursor_of_a_since_poll(self):
        server, client = self.serve(json_reply(200, _events_reply(["1"], False)))
        self.assertIsNone(client.list_trajectory_events("t1")["nextCursor"])
        server.reply = json_reply(200, _events_reply([], False))
        poll = client.list_trajectory_events("t1", mode="since", cursor="c")
        self.assertEqual(poll["nextCursor"], "after-none")
        server.reply = json_reply(200, _events_reply(["1"], True))
        self.assertEqual(client.list_trajectory_events("t1")["nextCursor"], "after-1")

    def test_iterates_every_event_with_the_first_pages_through_cursor(self):
        def reply(handler: BaseHTTPRequestHandler) -> None:
            if "cursor=after-2" in handler.path:
                assert "through=through-3" in handler.path
                json_reply(200, _events_reply(["3"], False))(handler)
            else:
                json_reply(200, _events_reply(["1", "2"], True))(handler)

        server, client = self.serve(reply)
        ids = [e["eventId"] for e in client.iterate_trajectory_events("t1", limit=2)]
        self.assertEqual(ids, ["1", "2", "3"])
        self.assertEqual(len(server.requests), 2)
        self.assertEqual(
            server.requests[0]["path"],
            f"{PROJECT}/trajectories/t1/events?mode=history&limit=2",
        )


def _project_insight(insight_id, workflow_id):
    return dict(
        LOCATOR,
        insightId=insight_id,
        workflowId=workflow_id,
        kind="procedure",
        finding=f"finding {insight_id}",
        sourceEventIds=["e1"],
        assessorVersion="assessor-1",
        graphRevision=1,
    )


class ProjectInsightsTest(unittest.TestCase):
    def serve(self, reply):
        server = FakeIntelligence(reply)
        self.addCleanup(server.close)
        client = LearningClient(
            app_api_url=server.url,
            organization_id="org",
            project_id="42",
            api_key="test-token",
        )
        return server, client

    def test_reads_one_page_with_a_null_workflow_for_unnamed_work(self):
        items = [_project_insight("i1", "checkout"), _project_insight("i2", None)]
        server, client = self.serve(
            json_reply(200, {"items": items, "nextCursor": "c2"})
        )
        self.assertEqual(
            client.list_project_insights(cursor="c1", limit=2),
            {"items": items, "nextCursor": "c2"},
        )
        self.assertEqual(server.requests[0]["method"], "GET")
        self.assertEqual(
            server.requests[0]["path"], f"{LEARNING}/insights?cursor=c1&limit=2"
        )

    def test_encodes_the_filter_and_cursor_as_query_parameters(self):
        server, client = self.serve(json_reply(200, {"items": [], "nextCursor": None}))
        client.list_project_insights(workflow_id="a b&c=d", cursor="x/y+z=", limit=100)
        client.list_project_insights()
        query = parse_qs(urlsplit(server.requests[0]["path"]).query)
        self.assertEqual(
            query, {"workflowId": ["a b&c=d"], "cursor": ["x/y+z="], "limit": ["100"]}
        )
        self.assertNotIn("&c=d&", server.requests[0]["path"])
        self.assertEqual(server.requests[1]["path"], f"{LEARNING}/insights")

    def test_iterates_to_the_last_page_cursor_with_the_same_filter_and_limit(self):
        pages = {
            "": {
                "items": [_project_insight("i1", "w"), _project_insight("i2", "w")],
                "nextCursor": "after-i2",
            },
            # An empty page in the middle is not the end.
            "after-i2": {"items": [], "nextCursor": "after-i2b"},
            "after-i2b": {"items": [_project_insight("i3", "w")], "nextCursor": None},
        }

        def reply(handler: BaseHTTPRequestHandler) -> None:
            cursor = parse_qs(urlsplit(handler.path).query).get("cursor", [""])[0]
            json_reply(200, pages[cursor])(handler)

        server, client = self.serve(reply)
        ids = [
            i["insightId"]
            for i in client.iterate_project_insights(workflow_id="w", limit=2)
        ]
        self.assertEqual(ids, ["i1", "i2", "i3"])
        self.assertEqual(
            [r["path"] for r in server.requests],
            [
                f"{LEARNING}/insights?workflowId=w&limit=2",
                f"{LEARNING}/insights?workflowId=w&cursor=after-i2&limit=2",
                f"{LEARNING}/insights?workflowId=w&cursor=after-i2b&limit=2",
            ],
        )

    def test_refuses_a_walk_whose_cursor_repeats(self):
        _, client = self.serve(json_reply(200, {"items": [], "nextCursor": "same"}))
        with self.assertRaisesRegex(LearningError, "^INVALID_RESPONSE$"):
            list(client.iterate_project_insights())

    def test_maps_a_denied_caller_a_missing_license_and_a_bad_reply(self):
        server, client = self.serve(json_reply(200, {}))
        for status, code in [
            (403, "ORG_ACCESS_DENIED"),
            (503, "MARKETPLACE_LICENSE_REQUIRED"),
            (400, "VALIDATION_ERROR"),
        ]:
            server.reply = json_reply(status, {"code": code, "retryable": False})
            with self.assertRaises(LearningError) as caught:
                client.list_project_insights()
            error = caught.exception
            self.assertEqual(
                (error.code, error.status, error.server_code, error.retryable),
                ("REQUEST_REFUSED", status, code, False),
            )
        server.reply = json_reply(200, {"items": [_project_insight("i1", None)]})
        with self.assertRaisesRegex(LearningError, "^INVALID_RESPONSE$"):
            client.list_project_insights()


class AtifReadTest(unittest.TestCase):
    def setUp(self):
        self.server = FakeIntelligence(json_reply(200, {}))
        self.addCleanup(self.server.close)
        self.client = LearningClient(
            app_api_url=self.server.url,
            organization_id="org",
            project_id="42",
            api_key="project-key",
        )

    def test_reads_a_closed_trajectory_as_atif(self):
        body = {"bundles": [ATIF_BUNDLE, ATIF_BUNDLE]}
        self.server.reply = json_reply(200, body)
        self.assertEqual(self.client.read_trajectory_atif("t/1"), body)
        [request] = self.server.requests
        self.assertEqual(request["method"], "GET")
        self.assertEqual(request["path"], f"{PROJECT}/trajectories/t%2F1?format=atif")
        self.assertEqual(request["headers"]["Authorization"], "Bearer project-key")

    def test_refuses_a_reply_that_is_not_a_list_of_bundles(self):
        bad_trajectory = dict(ATIF_BUNDLE, trajectory=dict(schema_version="ATIF-v1.7"))
        for body in (
            {"summary": True},
            {"bundles": "none"},
            {"bundles": [ATIF_BUNDLE] * 33},
            {"bundles": [bad_trajectory]},
            {"bundles": [dict(ATIF_BUNDLE, media=[])]},
            {"bundles": ["x"]},
        ):
            with self.subTest(body=str(body)[:40]):
                self.server.reply = json_reply(200, body)
                with self.assertRaisesRegex(LearningError, "^INVALID_RESPONSE$"):
                    self.client.read_trajectory_atif("t1")

    def test_reports_an_open_trajectory_and_a_too_large_export(self):
        cases = [
            (409, "TRAJECTORY_NOT_SEALED", True, "TRAJECTORY_NOT_SEALED"),
            (413, "TRAJECTORY_ATIF_TOO_LARGE", False, "TRAJECTORY_ATIF_TOO_LARGE"),
            # The same codes on another status are not these errors.
            (400, "TRAJECTORY_NOT_SEALED", True, "REQUEST_REFUSED"),
            (404, "TRAJECTORY_NOT_FOUND", False, "REQUEST_REFUSED"),
        ]
        for status, server_code, retryable, code in cases:
            with self.subTest(status=status):
                self.server.reply = json_reply(
                    status, {"code": server_code, "retryable": retryable}
                )
                with self.assertRaises(LearningError) as caught:
                    self.client.read_trajectory_atif("t1")
                error = caught.exception
                self.assertEqual(
                    (error.code, error.status, error.retryable, error.server_code),
                    (code, status, retryable, server_code),
                )
                self.assertEqual(str(error), code)


class ProjectKeyTest(unittest.TestCase):
    def test_reads_every_learning_output_with_a_project_key(self):
        body = {
            "items": [], "entries": [], "records": [], "citations": [],
            "nextCursor": None, "revision": 1, "throughCursor": None, "hasMore": False,
            "total": 0, "completionRate": None, "correctionRate": None,
            "workflowId": "w", "version": 1, "files": {}, "filesDigest": None,
            "reviewerId": "r", "trajectoryId": "t", "endUserId": "u", "eventCount": 0,
            "acceptance": "accepted", "mergedInto": None, "source": None, "bundles": [],
        }  # fmt: skip
        server = FakeIntelligence(json_reply(200, body))
        self.addCleanup(server.close)
        client = LearningClient(
            app_api_url=server.url,
            organization_id="org",
            project_id="42",
            api_key="project-key",
        )
        reads = [
            client.list_workflows,
            lambda: client.read_workflow("w"),
            lambda: client.read_workflow_acceptance("w"),
            lambda: client.list_occurrences("w"),
            lambda: client.read_workflow_evidence("w"),
            lambda: client.list_insights("w"),
            client.list_project_insights,
            lambda: client.read_metrics("w"),
            lambda: client.read_skill_draft("w"),
            lambda: client.read_skill_checkpoint("w", version=1, files_digest="d"),
            client.read_project_graph,
            client.list_trajectories,
            lambda: client.read_trajectory("t"),
            lambda: client.read_trajectory_atif("t"),
            lambda: client.list_trajectory_events("t"),
        ]
        for read in reads:
            read()
        self.assertEqual(len(server.requests), len(reads))
        for request in server.requests:
            self.assertEqual(request["headers"]["Authorization"], "Bearer project-key")


class PaginateTest(unittest.TestCase):
    def test_walks_every_page_through_an_empty_one_over_http(self):
        pages = {
            None: {"items": [{"workflowId": "a"}], "nextCursor": "c1"},
            "c1": {"items": [], "nextCursor": "c2"},
            "c2": {
                "items": [{"workflowId": "b"}, {"workflowId": "c"}],
                "nextCursor": None,
            },
        }

        def reply(handler: BaseHTTPRequestHandler) -> None:
            cursor = None
            if "cursor=" in handler.path:
                cursor = handler.path.split("cursor=")[1].split("&")[0]
            json_reply(200, pages[cursor])(handler)

        server = FakeIntelligence(reply)
        self.addCleanup(server.close)
        client = LearningClient(
            app_api_url=server.url,
            organization_id="org",
            project_id="42",
            api_key="k",
        )
        ids = [w["workflowId"] for w in paginate(client.list_workflows, limit=2)]
        self.assertEqual(ids, ["a", "b", "c"])
        self.assertEqual(
            [r["path"] for r in server.requests],
            [
                f"{LEARNING}/workflows?limit=2",
                f"{LEARNING}/workflows?cursor=c1&limit=2",
                f"{LEARNING}/workflows?cursor=c2&limit=2",
            ],
        )

    def test_refuses_a_repeated_cursor(self):
        seen = []

        def list_page(**options):
            return {"items": [1], "nextCursor": "same"}

        with self.assertRaises(LearningError) as caught:
            for item in paginate(list_page):
                seen.append(item)
        self.assertEqual(caught.exception.code, "INVALID_RESPONSE")
        self.assertEqual(seen, [1, 1])

    def test_passes_the_callers_options_on_every_page(self):
        calls = []
        replies = iter(
            [{"items": [], "nextCursor": "n"}, {"items": [], "nextCursor": None}]
        )

        def list_page(**options):
            calls.append(options)
            return next(replies)

        self.assertEqual(list(paginate(list_page, limit=3)), [])
        self.assertEqual(calls, [{"limit": 3}, {"limit": 3, "cursor": "n"}])


if __name__ == "__main__":
    unittest.main()
