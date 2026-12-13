import unittest

import httpx
from fake import ROOT, Fake, body, reply
from learning_sdk import (
    AsyncLearningSdk,
    LearningError,
    LearningSdk,
    SkillDraftMarker,
    WorkflowCapability,
)

PROJECT = f"{ROOT}/learning"
WORKFLOWS = f"{PROJECT}/workflows"
WORKFLOW = f"{WORKFLOWS}/book"
REF = "f" * 64
ETAG = f'"{REF}"'
ACCOUNT = {
    "api_key": None,
    "access_token": "account",
    "organization_id": "org_1",
    "project_id": "42",
}
RECEIPT = {"workflowId": "book", "version": 3}
ATTEMPT = {
    "workflowId": "book",
    "matchedWorkflowId": "old-book",
    "occurrenceId": "attempt",
    "assessmentId": "assessment",
    "sourceId": "source",
    "trajectoryId": "trajectory",
    "revisionId": "revision",
    "graphRevision": 17,
    "sourceEventIds": ["readback"],
    "observedAt": "2026-12-13T00:00:00.000Z",
    "completion": "incomplete",
    "correction": "uncorrected",
    "included": True,
    "reviewVersion": 0,
    "goalAnchor": "request",
    "goalLabel": "Book after 8",
    "definitionVersion": 2,
    "assessorVersion": "v3",
    "reasons": {"completion": "Readback confirmed 7 PM."},
}


def page(*items: dict, cursor: str | None = None) -> dict:
    return {"items": items, "nextCursor": cursor}


def account_write(request: httpx.Request) -> httpx.Response:
    if request.headers.get("authorization") != "Bearer account":
        return httpx.Response(401)
    return httpx.Response(200, json={**body(request), "version": 1})


class LearningProjectTest(unittest.TestCase):
    def test_injected_client_auth_cannot_override_an_account_write(self) -> None:
        http = httpx.Client(transport=httpx.MockTransport(account_write), auth=("other", "other"))
        with LearningSdk(http_client=http, **ACCOUNT) as sdk:
            result = sdk.settings.update(
                auto_accept_workflows=True, auto_publish_skills=False,
                expected_version=0, idempotency_key="settings",
            )
            self.assertEqual(result.version, 1)

    def test_workflow_search_preserves_query_and_reads_acceptance(self) -> None:
        def workflows(request: httpx.Request) -> httpx.Response:
            cursor = request.url.params.get("cursor")
            row = {
                "workflowId": "book-again" if cursor else "book",
                "version": 2,
                "acceptance": "suggested",
                "mergedInto": None,
                "origin": "discovered",
                "name": "Book",
                "description": "Reserve an appointment.",
                "outcome": "It is confirmed.",
                "conditions": ["After 8 PM"],
                "humanDecisions": [],
                "capabilities": [{"name": "Book appointment", "capabilityRef": REF}],
                "source": {
                    "sourceId": "source",
                    "trajectoryId": "trajectory",
                    "revisionId": "revision",
                },
            }
            return reply(200, page(row, cursor=None if cursor else "continue"))

        fake = Fake(
            {
                f"GET {WORKFLOWS}": workflows,
                f"GET {WORKFLOW}/acceptance": reply(
                    200, {"acceptance": "suggested", "mergedInto": None, "version": 2}
                ),
            }
        )
        with fake.sync() as sdk:
            rows = list(sdk.workflows.list(search="Reserve", limit=1))
            self.assertEqual([row.workflow_id for row in rows], ["book", "book-again"])
            self.assertEqual(
                rows[0].capabilities[0], WorkflowCapability("Book appointment", capability_ref=REF)
            )
            self.assertEqual(rows[0].source.revision_id, "revision")
            self.assertEqual(sdk.workflows.get_acceptance("book").version, 2)
            self.assertEqual(dict(fake.calls[1].url.params), {"q": "Reserve", "limit": "1"})
            self.assertEqual(
                dict(fake.calls[2].url.params),
                {
                    "q": "Reserve",
                    "limit": "1",
                    "cursor": "continue",
                },
            )

    def test_workflow_mutations_preserve_capability_identity_and_read_version(self) -> None:
        fake = Fake(
            {
                f"POST {WORKFLOWS}": reply(201, RECEIPT),
                f"PUT {WORKFLOW}": reply(200, RECEIPT),
                f"PUT {WORKFLOW}/acceptance": reply(200, RECEIPT),
                f"POST {WORKFLOW}/merges": reply(201, RECEIPT),
                f"DELETE {WORKFLOW}": reply(204),
            }
        )
        with fake.sync(**ACCOUNT) as sdk:
            result = sdk.workflows.create(
                name="Book", description="", outcome="Confirmed", idempotency_key="create"
            )
            self.assertEqual(result.workflow_id, "book")
            self.assertEqual(
                body(fake.calls[-1]),
                {
                    "name": "Book",
                    "description": "",
                    "outcome": "Confirmed",
                    "origin": "description",
                    "conditions": [],
                    "humanDecisions": [],
                    "capabilities": [],
                },
            )
            self.assertNotIn("if-match", fake.calls[-1].headers)
            sdk.workflows.save(
                "book",
                name="Book",
                description="",
                outcome="Confirmed",
                origin="description",
                conditions=[],
                human_decisions=[],
                capabilities=[WorkflowCapability("Confirm booking", "Check service result", REF)],
                expected_version=2,
                idempotency_key="save",
            )
            self.assertEqual(
                body(fake.calls[-1])["capabilities"],
                [
                    {
                        "name": "Confirm booking",
                        "guidance": "Check service result",
                        "capabilityRef": REF,
                    }
                ],
            )
            self.assertNotIn("source", body(fake.calls[-1]))
            self.assertEqual(fake.calls[-1].headers["if-match"], '"2"')
            self.assertEqual(fake.calls[-1].headers["idempotency-key"], "save")
            sdk.workflows.set_acceptance(
                "book", acceptance="dismissed", expected_version=3, idempotency_key="dismiss"
            )
            self.assertEqual(body(fake.calls[-1]), {"acceptance": "dismissed"})
            sdk.workflows.merge(
                "book",
                destination_workflow_id="another",
                expected_version=4,
                idempotency_key="merge",
            )
            self.assertEqual(body(fake.calls[-1]), {"destinationWorkflowId": "another"})
            sdk.workflows.withdraw("book", expected_version=5, idempotency_key="withdraw")
            self.assertEqual(fake.calls[-1].headers["if-match"], '"5"')
            self.assertEqual(fake.calls[-1].content, b"")

    def test_attempt_provenance_and_versioned_correction(self) -> None:
        path = f"{PROJECT}/assessments/assessment/occurrences/attempt/correction"
        fake = Fake(
            {
                f"GET {WORKFLOW}/occurrences": reply(200, page(ATTEMPT)),
                f"GET {path}": reply(
                    200,
                    {
                        "version": 0,
                        "included": True,
                        "completion": "incomplete",
                        "correction": "uncorrected",
                        "reason": None,
                        "reviewerId": None,
                        "reviewedAt": None,
                    },
                ),
                f"PUT {path}": reply(
                    412, {"code": "LEARNING_VERSION_CONFLICT", "detail": "private"}
                ),
            }
        )
        with fake.sync(**ACCOUNT) as sdk:
            listed = sdk.workflows.list_attempts(
                "book",
                inclusion="excluded",
                start="2026-12-01T00:00:00Z",
            ).items[0]
            self.assertEqual(fake.calls[0].url.params["inclusion"], "excluded")
            self.assertEqual(fake.calls[0].url.params["start"], "2026-12-01T00:00:00.000Z")
            self.assertEqual(listed.definition_version, 2)
            self.assertEqual(listed.reasons.completion, "Readback confirmed 7 PM.")
            self.assertEqual(listed.source_event_ids, ["readback"])
            state = sdk.attempts.get_correction(listed.assessment_id, listed.occurrence_id)
            self.assertIsNone(state.reviewer_id)
            with self.assertRaises(LearningError) as caught:
                sdk.attempts.correct(
                    listed.assessment_id,
                    listed.occurrence_id,
                    completion="incomplete",
                    correction="corrected",
                    included=False,
                    reason="The recorded time changed",
                    expected_version=state.version,
                    idempotency_key="review",
                )
            self.assertEqual(caught.exception.status, 412)
            self.assertEqual(caught.exception.code, "CONFLICT")
            self.assertNotIn("private", str(caught.exception))
            self.assertEqual(fake.calls[-1].headers["if-match"], '"0"')
            self.assertFalse(body(fake.calls[-1])["included"])

    def test_workflow_graph_links_the_teaching_to_its_recording_evidence(self) -> None:
        evidence = {
            "kind": "recording",
            "workflowId": "book",
            "sourceId": "screen",
            "trajectoryId": "recording",
            "revisionId": "r1",
            "eventIds": ["e1"],
        }
        fake = Fake(
            {
                f"GET {WORKFLOW}/graph": reply(
                    200,
                    {
                        "workflowId": "book",
                        "graphVersion": 3,
                        "activities": [
                            {
                                "key": "act",
                                "title": "Check availability",
                                "kind": "action",
                                "sharedWith": [{"workflowId": "book-room", "name": "Book a room"}],
                                "citations": [evidence],
                            }
                        ],
                        "transitions": [{"from": "act", "to": "goal"}],
                        "teaching": [
                            {
                                "id": "teach",
                                "statement": "Check for 8 PM availability.",
                                "intent": "guidance",
                                "condition": None,
                                "operationKey": "find-time",
                                "transferred": False,
                                "evidence": {
                                    **evidence,
                                    "spans": [{"eventId": "e1", "startMs": 10, "endMs": 20}],
                                },
                            }
                        ],
                        "uncertainties": [],
                    },
                ),
            }
        )
        with fake.sync(**ACCOUNT) as sdk:
            graph = sdk.workflows.get_graph("book")
            self.assertEqual(graph.graph_version, 3)
            self.assertEqual(graph.activities[0].shared_with[0].workflow_id, "book-room")
            self.assertEqual(graph.activities[0].citations[0].revision_id, "r1")
            self.assertEqual(graph.teaching[0].evidence.spans[0].end_ms, 20)
            self.assertEqual(graph.transitions[0].from_key, "act")

    def test_requires_access_token_before_sending_and_rejects_dot_segments(self) -> None:
        fake = Fake()
        with fake.sync(organization_id="org_1", project_id="42") as sdk:
            for op in (
                lambda: sdk.workflows.get_graph("book"),
                lambda: sdk.skills.list_drafts(known=[]),
                lambda: sdk.evals.list_suites(),
                lambda: sdk.inbox.get_counts(),
                lambda: sdk.attempts.get_correction("assessment", "attempt"),
            ):
                with self.assertRaises(LearningError) as caught:
                    op()
                self.assertEqual(caught.exception.code, "FORBIDDEN")
            with self.assertRaises(LearningError) as caught:
                sdk.workflows.get("..")
            self.assertEqual(caught.exception.code, "INVALID_ARGUMENT")
        self.assertEqual(fake.calls, [])


class AsyncProjectTest(unittest.IsolatedAsyncioTestCase):
    async def test_injected_client_auth_cannot_override_an_account_write(self) -> None:
        http = httpx.AsyncClient(
            transport=httpx.MockTransport(account_write), auth=("other", "other")
        )
        async with AsyncLearningSdk(http_client=http, **ACCOUNT) as sdk:
            result = await sdk.settings.update(
                auto_accept_workflows=True, auto_publish_skills=False,
                expected_version=0, idempotency_key="settings",
            )
            self.assertEqual(result.version, 1)

    async def test_evals_follow_the_correct_cursor_and_keep_revision_metadata(self) -> None:
        suite = f"{PROJECT}/eval-suites/booking/revisions"
        revision = f"{suite}/2"

        reviewed = {
            "id": "trial",
            "reviews": [{
                "verdict": "confirmed",
                "reviewer": "pm",
                "reviewedAt": "2026-12-01T12:00:00Z",
                "note": "Verified the time",
            }],
        }

        def cases(request: httpx.Request) -> httpx.Response:
            case_id = "second" if request.url.params.get("cursor") else "first"
            return reply(
                200,
                {
                    "suiteId": "booking",
                    "revision": 2,
                    "name": "Booking",
                    "caseCount": 2,
                    "provenance": {"sample": "2026-12-13"},
                    "cases": [
                        {
                            "id": case_id,
                            "input": {"request": "After 8 PM"},
                            "metadata": {},
                            "split": "heldout",
                            "criteria": [{"id": "time", "definition": "After 8 PM"}],
                            "attempts": [reviewed],
                            "mappings": [
                                {
                                    "criterionId": "time",
                                    "workflowId": "book",
                                    "path": "outcome",
                                    "target": "Confirmed time after 8 PM",
                                    "occurrence": None,
                                }
                            ],
                        }
                    ],
                    "nextCursor": "next" if case_id == "first" else None,
                },
            )

        def coverage(request: httpx.Request) -> httpx.Response:
            return reply(
                200,
                {
                    "status": "available",
                    "nextCursor": None,
                    "items": [
                        {
                            "workflowId": "book",
                            "name": "Booking",
                            "acceptance": "accepted",
                            "coverage": "partial",
                            "criteria": [
                                {
                                    "suiteId": "booking",
                                    "revision": 2,
                                    "caseId": "first",
                                    "criterionId": "time",
                                    "path": "outcome",
                                    "criterionRef": REF,
                                    "target": "Confirmed time after 8 PM",
                                }
                            ],
                            "suggestions": [],
                            **(
                                {}
                                if request.url.params.get("criteriaCursor")
                                else {"criteriaNextCursor": "criterion-page"}
                            ),
                        }
                    ],
                },
            )

        fake = Fake(
            {
                f"GET {revision}": cases,
                f"GET {PROJECT}/eval-coverage": coverage,
                f"GET {revision}/attempts": reply(200, page(ATTEMPT)),
                f"POST {suite}": reply(
                    201,
                    {
                        "suiteId": "booking",
                        "revision": 2,
                        "name": "Booking",
                        "caseCount": 2,
                    },
                ),
            }
        )
        async with fake.async_(**ACCOUNT) as sdk:
            first = await sdk.evals.list_cases("booking", 2, limit=1)
            assert first.eval_revision is not None
            self.assertEqual(first.eval_revision.provenance["sample"], "2026-12-13")
            self.assertEqual([case.id async for case in first], ["first", "second"])
            self.assertEqual(first.items[0].mappings[0].path, "outcome")
            review = first.items[0].attempts[0].reviews[0]
            self.assertEqual(review.reviewer, "pm")
            self.assertEqual(review.reviewed_at, "2026-12-01T12:00:00Z")
            self.assertEqual(review.note, "Verified the time")
            coverage_page = await sdk.evals.list_coverage(workflow_id="book")
            self.assertEqual(coverage_page.coverage_status, "available")
            row = coverage_page.items[0]
            later = await sdk.evals.list_coverage(
                workflow_id="book", criteria_cursor=row.criteria_next_cursor
            )
            self.assertIsNone(later.items[0].criteria_next_cursor)
            self.assertEqual(fake.calls[-1].url.params["criteriaCursor"], "criterion-page")
            attempts = await sdk.evals.list_attempts(
                "booking",
                2,
                workflow_id="book",
                criterion_ref=row.criteria[0].criterion_ref,
            )
            self.assertEqual(attempts.items[0].goal_anchor, "request")
            self.assertEqual(fake.calls[-1].url.params["criterionRef"], REF)
            imported = await sdk.evals.import_revision(
                "booking",
                2,
                content={"filename": "booking.jsonl", "content": "{}"},
                idempotency_key="import-2",
            )
            self.assertEqual(imported.case_count, 2)
            self.assertEqual(
                body(fake.calls[-1]),
                {
                    "revision": 2,
                    "content": {"filename": "booking.jsonl", "content": "{}"},
                },
            )
            self.assertEqual(fake.calls[-1].headers["idempotency-key"], "import-2")

    async def test_skill_edit_preserves_the_rest_of_the_reviewed_snapshot(self) -> None:
        path = f"{WORKFLOW}/skill"
        files = {"SKILL.md": "original", "references/a.md": "Keep this"}
        fake = Fake({
            f"GET {path}": reply(200, {**RECEIPT, "filesDigest": None, "files": files}),
            f"PUT {path}": reply(200, {**RECEIPT, "version": 4, "filesDigest": None}),
        })
        async with fake.async_(**ACCOUNT) as sdk:
            draft = await sdk.skills.get_draft("book")
            saved = await sdk.skills.save(draft, {"SKILL.md": "new"}, idempotency_key="edit")
            self.assertEqual(saved.version, 4)
            self.assertEqual(draft.files, files)
            with self.assertRaises(LearningError) as large:
                await sdk.skills.save(draft, {"SKILL.md": "é" * 51200}, idempotency_key="large")
            self.assertEqual(large.exception.code, "INVALID_ARGUMENT")
            self.assertFalse(large.exception.retryable)
            self.assertEqual(len(fake.calls), 2)
            self.assertEqual(body(fake.calls[-1]), {"files": {**files, "SKILL.md": "new"}})
            self.assertEqual(fake.calls[-1].headers["if-match"], '"3"')

    async def test_skill_queries_and_undo_keep_marker_and_condition(self) -> None:
        draft_receipt = {"workflowId": "book", "version": 4, "filesDigest": None}
        change = "44444444-4444-4444-8444-444444444444"
        change_row = {
            "changeId": change,
            "actorId": "worker",
            "actorName": None,
            "baseVersion": 2,
            "resultVersion": 3,
            "baseSeq": 1,
            "resultSeq": 2,
            "kind": "recording",
            "causeId": "lesson",
            "reason": "Enforce the time limit.",
            "revertsId": None,
            "createdAt": "2026-12-13T00:00:00Z",
            "affectsAuthoredContent": False,
        }

        def drafts(request: httpx.Request) -> httpx.Response:
            if body(request).get("cursor"):
                return reply(
                    200,
                    page(
                        {
                            "workflowId": "room",
                            "version": 5,
                            "durableSeq": 3,
                            "files": {"SKILL.md": "Book room"},
                        }
                    ),
                )
            return reply(
                200,
                page(
                    {
                        "workflowId": "book",
                        "version": 2,
                        "durableSeq": 1,
                        "files": None,
                    },
                    cursor="next",
                ),
            )

        fake = Fake(
            {
                f"POST {PROJECT}/skill-draft-queries": drafts,
                f"GET {WORKFLOW}/skill/changes": reply(200, page(change_row)),
                f"GET {WORKFLOW}/skill/changes/{change}": reply(
                    200,
                    {
                        **change_row,
                        "before": {"SKILL.md": "Book"},
                        "after": {"SKILL.md": "Book after 8"},
                        "evidence": [
                            {
                                "recordingId": "demo",
                                "revisionId": "r1",
                                "eventIds": ["e1"],
                                "spans": [{"startMs": 4, "endMs": 5}],
                            }
                        ],
                    },
                ),
                f"POST {WORKFLOW}/skill/revisions": reply(200, draft_receipt),
            }
        )
        async with fake.async_(**ACCOUNT) as sdk:
            marker = SkillDraftMarker("book", 2, 1)
            rows = [row async for row in sdk.skills.list_drafts(known=[marker])]
            self.assertEqual([row.files for row in rows], [None, {"SKILL.md": "Book room"}])
            self.assertEqual(
                body(fake.calls[0]),
                {"known": [{"workflowId": "book", "version": 2, "durableSeq": 1}]},
            )
            self.assertEqual(body(fake.calls[1]), {**body(fake.calls[0]), "cursor": "next"})
            changes = await sdk.skills.list_changes("book")
            self.assertEqual(changes.items[0].reason, "Enforce the time limit.")
            detail = await sdk.skills.get_change("book", changes.items[0].change_id)
            self.assertEqual(detail.before["SKILL.md"], "Book")
            self.assertEqual(detail.evidence[0].recording_id, "demo")
            self.assertEqual(detail.evidence[0].spans[0].start_ms, 4)
            recovered = await sdk.skills.recover(
                "book",
                change,
                action="undo",
                expected_version=3,
                idempotency_key="undo",
            )
            self.assertEqual(recovered.version, 4)
            self.assertIsNone(recovered.files_digest)
            self.assertEqual(body(fake.calls[-1]), {"changeId": change, "action": "undo"})
            self.assertEqual(fake.calls[-1].headers["if-match"], '"3"')

    async def test_inbox_updates_personal_state_using_the_current_etag(self) -> None:
        path = f"{PROJECT}/insight-inbox/{REF}/read-state"
        state = {
            "lineageId": REF,
            "contentVersion": REF,
            "read": False,
            "readAt": None,
            "etag": ETAG,
        }
        fake = Fake(
            {
                f"GET {path}": reply(200, state),
                f"PUT {path}": reply(
                    200, {**state, "read": True, "readAt": "2026-12-13T00:00:00Z"}
                ),
            }
        )
        async with fake.async_(**ACCOUNT) as sdk:
            observed = await sdk.inbox.get_read_state(REF)
            self.assertFalse(observed.read)
            marked = await sdk.inbox.set_read_state(
                REF,
                read=True,
                if_match=observed.etag,
                idempotency_key="mark-read",
            )
            self.assertTrue(marked.read)
            self.assertEqual(fake.calls[-1].headers["if-match"], ETAG)
            self.assertEqual(body(fake.calls[-1]), {"read": True})
