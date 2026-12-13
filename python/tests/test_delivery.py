from __future__ import annotations

import io
import unittest
from zipfile import ZipFile

import httpx

from fake import ROOT, Fake, body, reply
from learning_sdk import AsyncLearningSdk, LearningError

RELEASE_ID = "50a560c2-9ff3-4223-8775-3ae3b7723f0d"
PRIOR_ID = "0cca5ea1-80b1-4f90-a986-1c64422f5fd9"
DIGEST = "a" * 64
REVISION = "9007199254740993"
ETAG = '"' + "e" * 64 + '"'
RUNTIME = "/api/v2/runtime/agents/checkout%3Apublic/skill-bundle"
RELEASES = f"{ROOT}/learning/releases"
SETTINGS = f"{ROOT}/learning/project-settings"
DESTINATION = f"{ROOT}/learning/agents/checkout/destinations/checkout%3Apublic"

ACCOUNT = {
    "api_key": None,
    "access_token": "account",
    "organization_id": "org_1",
    "project_id": "42",
}
IDENTITY = {
    "releaseId": RELEASE_ID,
    "parentReleaseId": PRIOR_ID,
    "registryRevision": REVISION,
    "manifestDigest": DIGEST,
    "actorId": "pm",
    "createdAt": "2026-12-12T23:00:00.000Z",
}
RELEASE = {
    **IDENTITY,
    "checkpoints": [
        {
            "workflowId": "checkout",
            "workflowName": "Checkout",
            "version": 2,
            "filesDigest": DIGEST,
        }
    ],
}
CONFIG = {"version": 0, "mode": None, "releaseId": None, "targetKind": None}
AUTOMATION = {"autoAcceptWorkflows": False, "autoPublishSkills": True}


def make_zip() -> bytes:
    stream = io.BytesIO()
    with ZipFile(stream, "w") as archive:
        archive.writestr("manifest.json", "{}")
    return stream.getvalue()


ZIP = make_zip()


def bundle_headers(revision_header: str) -> dict[str, str]:
    return {
        "etag": ETAG,
        "content-type": "application/zip",
        revision_header: REVISION,
        "x-learning-release-id": RELEASE_ID,
    }


class DeliveryTests(unittest.TestCase):
    def test_runtime_rechecks_authorization_and_never_reuses_unavailable_bundle(
        self,
    ) -> None:
        unavailable = 0

        def runtime(request: httpx.Request) -> httpx.Response:
            if unavailable:
                code = (
                    "LEARNING_RESOURCE_NOT_FOUND"
                    if unavailable == 404
                    else "LEARNING_DELIVERY_UNAVAILABLE"
                )
                return reply(unavailable, {"code": code})
            headers = bundle_headers("x-copilotkit-skills-revision")
            if request.headers.get("if-none-match") == ETAG:
                return httpx.Response(304, headers=headers)
            return httpx.Response(200, content=ZIP, headers=headers)

        fake = Fake({f"GET {RUNTIME}": runtime})
        with fake.sync(api_key="project") as client:
            downloaded = client.runtime.download_skill_bundle(
                destination_id="checkout:public"
            )
            self.assertEqual(downloaded.bytes, ZIP)
            self.assertEqual(downloaded.release_id, RELEASE_ID)
            self.assertEqual(downloaded.registry_revision, REVISION)
            self.assertEqual(downloaded.status, "downloaded")
            current = client.runtime.download_skill_bundle(
                "checkout:public", if_none_match=ETAG
            )
            self.assertEqual(
                (current.status, current.etag, current.bytes),
                ("not-modified", ETAG, None),
            )
            for unavailable, code in ((404, "NOT_FOUND"), (503, "SERVER_ERROR")):
                with self.assertRaises(LearningError) as caught:
                    client.runtime.download_skill_bundle(
                        "checkout:public", if_none_match=ETAG
                    )
                self.assertEqual(caught.exception.code, code)
            with self.assertRaises(LearningError) as insufficient:
                client.settings.get()
            self.assertEqual(insufficient.exception.code, "FORBIDDEN")
        self.assertEqual(fake.paths(), [f"GET {RUNTIME}"] * 4)
        self.assertEqual(
            [call.headers["authorization"] for call in fake.calls],
            ["Bearer project"] * 4,
        )

    def test_preview_and_release_writes_keep_the_reviewed_revision_and_idempotency_key(
        self,
    ) -> None:
        payloads = []

        def page(request: httpx.Request) -> httpx.Response:
            self.assertEqual(request.url.params["limit"], "2")
            if request.url.params.get("cursor") == "next":
                return reply(200, {"items": [], "nextCursor": None})
            return reply(
                200,
                {"items": [{**IDENTITY, "checkpointCount": 1}], "nextCursor": "next"},
            )

        def preview(request: httpx.Request) -> httpx.Response:
            self.assertEqual(
                dict(request.url.params),
                {
                    "kind": "publish-skill",
                    "workflowId": "checkout",
                    "expectedVersion": "2",
                    "filesDigest": DIGEST,
                },
            )
            return reply(
                200,
                {
                    "expectedRegistryRevision": REVISION,
                    "manifestDigest": DIGEST,
                    "checkpointCount": 1,
                    "counts": {"added": 1, "updated": 0, "removed": 0},
                    "entries": [
                        {
                            "workflowId": "checkout",
                            "workflowName": "Checkout",
                            "beforeVersion": None,
                            "afterVersion": 2,
                        }
                    ],
                },
            )

        def save(request: httpx.Request) -> httpx.Response:
            self.assertNotIn("if-match", request.headers)
            key = request.headers["idempotency-key"]
            payloads.append((key, body(request)))
            if key == "retry-publication":
                return reply(201, RELEASE)
            return reply(409, {"code": "SKILL_REGISTRY_STALE", "retryable": False})

        fake = Fake(
            {
                f"GET {RELEASES}": page,
                f"GET {RELEASES}/{RELEASE_ID}": reply(200, RELEASE),
                f"GET {ROOT}/learning/release-head": reply(
                    200, {"releaseId": None, "registryRevision": "0"}
                ),
                f"GET {ROOT}/learning/release-preview": preview,
                f"POST {RELEASES}": save,
            }
        )
        with fake.sync(**ACCOUNT) as client:
            self.assertIsNone(client.releases.head().release_id)
            self.assertEqual(
                [row.release_id for row in client.releases.list(limit=2)], [RELEASE_ID]
            )
            self.assertEqual(
                client.releases.get(RELEASE_ID).checkpoints[0].workflow_id, "checkout"
            )
            operation = {
                "kind": "publish-skill",
                "workflow_id": "checkout",
                "expected_version": 2,
                "files_digest": DIGEST,
            }
            reviewed = client.releases.preview(operation)
            self.assertEqual(reviewed.counts.added, 1)
            self.assertEqual(reviewed.entries[0].after_version, 2)
            for _ in range(2):
                release = client.releases.publish(
                    operation,
                    expected_registry_revision=reviewed.expected_registry_revision,
                    reviewed_manifest_digest=reviewed.manifest_digest,
                    idempotency_key="retry-publication",
                )
                self.assertEqual(release.release_id, RELEASE_ID)
            with self.assertRaises(LearningError) as stale:
                client.releases.rollback(
                    {"kind": "rollback-project", "release_id": PRIOR_ID},
                    expected_registry_revision=REVISION,
                    idempotency_key="stale-rollback",
                )
            self.assertEqual(
                (stale.exception.code, stale.exception.status), ("CONFLICT", 409)
            )
        self.assertEqual(payloads[0], payloads[1])
        self.assertEqual(
            payloads[0][1],
            {
                "operation": {
                    "kind": "publish-skill",
                    "workflowId": "checkout",
                    "expectedVersion": 2,
                    "filesDigest": DIGEST,
                },
                "expectedRegistryRevision": REVISION,
                "reviewedManifestDigest": DIGEST,
            },
        )
        self.assertEqual(
            payloads[2],
            (
                "stale-rollback",
                {
                    "operation": {"kind": "rollback-project", "releaseId": PRIOR_ID},
                    "expectedRegistryRevision": REVISION,
                },
            ),
        )


class AsyncDeliveryTests(unittest.IsolatedAsyncioTestCase):
    async def test_settings_and_destinations_use_resource_versions(self) -> None:
        active = {
            "mode": "pin",
            "version": 1,
            "targetKind": "runtime",
            "release": RELEASE,
        }

        def settings(request: httpx.Request) -> httpx.Response:
            self.assertEqual(body(request), AUTOMATION)
            if request.headers["if-match"] == '"1"':
                self.assertEqual(request.headers["idempotency-key"], "reviewed")
                return reply(200, {**AUTOMATION, "version": 2})
            self.assertEqual(request.headers["if-match"], '"0"')
            return reply(412, {"code": "LEARNING_VERSION_CONFLICT"})

        def destination(request: httpx.Request) -> httpx.Response:
            change = body(request)
            mode = change["mode"]
            self.assertEqual(
                change, {"mode": mode, "releaseId": RELEASE_ID, "targetKind": "runtime"}
            )
            self.assertEqual(
                request.headers["if-match"], '"1"' if mode == "revoked" else '"0"'
            )
            if mode == "follow":
                return reply(412, {"code": "LEARNING_VERSION_CONFLICT"})
            if mode == "revoked":
                return reply(
                    200, {**active, "mode": mode, "version": 2, "release": None}
                )
            return reply(200, active)

        def plugin(request: httpx.Request) -> httpx.Response:
            self.assertEqual(request.url.params["target"], "openai")
            if request.headers.get("if-none-match") == ETAG:
                return httpx.Response(304)
            return httpx.Response(
                200,
                content=ZIP,
                headers={
                    "content-type": "application/zip",
                    "etag": ETAG,
                    "content-disposition": 'attachment; filename="learning-checkout-openai-1.zip"',
                },
            )

        fake = Fake(
            {
                f"GET {SETTINGS}": reply(200, {**AUTOMATION, "version": 1}),
                f"PUT {SETTINGS}": settings,
                f"GET {DESTINATION}": reply(200, active),
                f"GET {DESTINATION}/config": reply(200, CONFIG),
                f"GET {DESTINATION}/history": reply(
                    200, {"items": [CONFIG], "nextCursor": None}
                ),
                f"PUT {DESTINATION}": destination,
                f"GET {DESTINATION}/bundle": httpx.Response(
                    304, headers=bundle_headers("x-learning-registry-revision")
                ),
                f"GET {RELEASES}/{RELEASE_ID}/plugin": plugin,
            }
        )
        async with fake.async_(**ACCOUNT) as client:
            current = await client.settings.get()
            changed = await client.settings.update(
                auto_accept_workflows=False,
                auto_publish_skills=True,
                expected_version=current.version,
                idempotency_key="reviewed",
            )
            self.assertEqual(changed.version, 2)
            with self.assertRaises(LearningError) as stale:
                await client.settings.update(
                    auto_accept_workflows=False,
                    auto_publish_skills=True,
                    expected_version=0,
                    idempotency_key="stale",
                )
            self.assertEqual(
                (stale.exception.code, stale.exception.status), ("CONFLICT", 412)
            )

            target = ("checkout", "checkout:public")
            config = await client.destinations.get_config(*target)
            self.assertEqual((config.mode, config.version), (None, 0))
            self.assertEqual(
                [row async for row in client.destinations.list_history(*target)],
                [config],
            )
            pinned = await client.destinations.pin(
                *target,
                RELEASE_ID,
                expected_version=config.version,
                idempotency_key="pin",
                target_kind="runtime",
            )
            self.assertEqual(
                (pinned.mode, pinned.release.release_id), ("pin", RELEASE_ID)
            )
            self.assertEqual(await client.destinations.get(*target), pinned)
            with self.assertRaises(LearningError) as conflict:
                await client.destinations.follow(
                    *target,
                    RELEASE_ID,
                    expected_version=config.version,
                    idempotency_key="follow",
                    target_kind="runtime",
                )
            self.assertEqual(conflict.exception.status, 412)
            same = await client.destinations.download_bundle(
                *target, if_none_match=ETAG
            )
            self.assertEqual(
                (same.status, same.registry_revision), ("not-modified", REVISION)
            )
            revoked = await client.destinations.revoke(
                *target,
                RELEASE_ID,
                expected_version=pinned.version,
                idempotency_key="revoke",
                target_kind="runtime",
            )
            self.assertEqual((revoked.mode, revoked.release), ("revoked", None))

            archive = await client.releases.download_plugin(RELEASE_ID, "openai")
            self.assertEqual(
                (archive.bytes, archive.file_name),
                (ZIP, "learning-checkout-openai-1.zip"),
            )
            same_plugin = await client.releases.download_plugin(
                RELEASE_ID, "openai", if_none_match=archive.etag
            )
            self.assertEqual(
                (same_plugin.status, same_plugin.etag, same_plugin.bytes),
                ("not-modified", ETAG, None),
            )

    async def test_async_download_refuses_redirect_mismatched_validator_and_overflow(
        self,
    ) -> None:
        class Huge(httpx.AsyncByteStream):
            closed = False
            chunks = 0

            async def __aiter__(self):
                chunk = bytes(1024 * 1024)
                for _ in range(35):
                    self.chunks += 1
                    yield chunk

            async def aclose(self) -> None:
                self.closed = True

        headers = bundle_headers("x-copilotkit-skills-revision")
        stream = Huge()
        replies = iter(
            [
                httpx.Response(
                    302, headers={"location": "https://other.example/archive"}
                ),
                httpx.Response(304, headers=headers),
                httpx.Response(200, content=b"broken archive", headers=headers),
                httpx.Response(200, headers=headers, stream=stream),
            ]
        )
        seen = []

        async def serve(request: httpx.Request) -> httpx.Response:
            seen.append(request.url.path)
            return next(replies)

        # The per-request redirect policy must win even with a caller-provided client.
        http_client = httpx.AsyncClient(
            transport=httpx.MockTransport(serve), follow_redirects=True
        )
        async with AsyncLearningSdk(
            api_key="project", http_client=http_client
        ) as client:
            for validator, status in (
                (None, 302),
                ('"different"', None),
                (None, None),
                (None, 200),
            ):
                with self.assertRaises(LearningError) as proof:
                    await client.runtime.download_skill_bundle(
                        destination_id="checkout:public", if_none_match=validator
                    )
                self.assertEqual(
                    (proof.exception.code, proof.exception.status),
                    ("INVALID_RESPONSE", status),
                )
        self.assertEqual(
            seen, ["/api/v2/runtime/agents/checkout:public/skill-bundle"] * 4
        )
        self.assertTrue(stream.closed)
        self.assertEqual(stream.chunks, 33)
