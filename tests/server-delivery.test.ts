import { zipSync } from "fflate";
import { createLearningSdk } from "learning-sdk";
import { expect, it } from "vitest";
import { fakeIntelligence, ROOT } from "./support/fake-intelligence";

const releaseId = "50a560c2-9ff3-4223-8775-3ae3b7723f0d";
const priorId = "0cca5ea1-80b1-4f90-a986-1c64422f5fd9";
const digest = "a".repeat(64);
const revision = "9007199254740993";
const etag = `"${"e".repeat(64)}"`;
const zip = zipSync({ "manifest.json": new TextEncoder().encode("{}") });
const zipBody = new Uint8Array(zip).buffer;
const runtime = "/api/v2/runtime/agents/checkout%3Apublic/skill-bundle";
const releases = `${ROOT}/learning/releases`;
const settings = `${ROOT}/learning/project-settings`;
const destination = `${ROOT}/learning/agents/checkout/destinations/checkout%3Apublic`;

const credentials = { organizationId: "org_1", projectId: "42", accessToken: "account" };
const releaseIdentity = {
  releaseId,
  registryRevision: revision,
  parentReleaseId: priorId,
  actorId: "pm",
  createdAt: "2026-12-12T23:00:00.000Z",
  manifestDigest: digest,
};
const release = {
  ...releaseIdentity,
  checkpoints: [
    { workflowId: "checkout", workflowName: "Checkout", version: 2, filesDigest: digest },
  ],
};

function bundleHeaders(revisionHeader: string): HeadersInit {
  return {
    "content-type": "application/zip",
    etag,
    [revisionHeader]: revision,
    "x-learning-release-id": releaseId,
  };
}

it("checks runtime authorization for every download, including revalidation after withdrawal", async () => {
  let failure = 0;
  const { fetch, calls } = fakeIntelligence({
    [`GET ${runtime}`]: ({ headers }) => {
      if (failure)
        return Response.json(
          {
            code: failure === 404 ? "LEARNING_RESOURCE_NOT_FOUND" : "LEARNING_DELIVERY_UNAVAILABLE",
          },
          { status: failure },
        );
      const responseHeaders = bundleHeaders("x-copilotkit-skills-revision");
      return headers.get("if-none-match") === etag
        ? new Response(null, { status: 304, headers: responseHeaders })
        : new Response(zipBody, { headers: responseHeaders });
    },
  });
  const learning = createLearningSdk({ apiKey: "project", fetch });
  expect(await learning.runtime.downloadSkillBundle("checkout:public")).toEqual({
    status: "downloaded",
    bytes: zip,
    etag,
    releaseId,
    registryRevision: revision,
  });
  expect(
    await learning.runtime.downloadSkillBundle("checkout:public", { ifNoneMatch: etag }),
  ).toEqual({
    status: "not-modified",
    etag,
    releaseId,
    registryRevision: revision,
  });
  failure = 404;
  await expect(
    learning.runtime.downloadSkillBundle("checkout:public", { ifNoneMatch: etag }),
  ).rejects.toMatchObject({
    code: "NOT_FOUND",
    serverCode: "LEARNING_RESOURCE_NOT_FOUND",
  });
  failure = 503;
  await expect(
    learning.runtime.downloadSkillBundle("checkout:public", { ifNoneMatch: etag }),
  ).rejects.toMatchObject({
    code: "SERVER_ERROR",
    serverCode: "LEARNING_DELIVERY_UNAVAILABLE",
  });
  expect(calls.map((call) => call.url.pathname)).toEqual(Array(4).fill(runtime));
  expect(calls.map((call) => call.headers.get("authorization"))).toEqual(
    Array(4).fill("Bearer project"),
  );
  expect(calls.map((call) => call.headers.get("if-none-match"))).toEqual([null, etag, etag, etag]);
});

it("rejects redirects, different validators, malformed ZIPs and bodies over 32 MiB", async () => {
  const validated = bundleHeaders("x-copilotkit-skills-revision");
  let closed = false;
  let sent = 0;
  const megabyte = new Uint8Array(1024 * 1024);
  const oversized = new ReadableStream({
    pull(controller) {
      sent++;
      controller.enqueue(megabyte);
    },
    cancel() {
      closed = true;
    },
  });
  const replies = [
    new Response(null, { status: 302, headers: { location: "https://other.example/zip" } }),
    new Response(null, { status: 304, headers: validated }),
    Response.json({ valid: false }, { headers: validated }),
    new Response(oversized, { headers: validated }),
  ];
  const { fetch } = fakeIntelligence({
    [`GET ${runtime}`]: () => {
      const response = replies.shift();
      if (!response) throw new Error("Unexpected request.");
      return response;
    },
  });
  const learning = createLearningSdk({ apiKey: "project", fetch });
  await expect(learning.runtime.downloadSkillBundle("checkout:public")).rejects.toMatchObject({
    code: "INVALID_RESPONSE",
    status: 302,
  });
  expect(fetch.mock.calls[0]?.[1]?.redirect).toBe("error");
  await expect(
    learning.runtime.downloadSkillBundle("checkout:public", { ifNoneMatch: '"different"' }),
  ).rejects.toMatchObject({
    code: "INVALID_RESPONSE",
  });
  await expect(learning.runtime.downloadSkillBundle("checkout:public")).rejects.toMatchObject({
    code: "INVALID_RESPONSE",
  });
  await expect(learning.runtime.downloadSkillBundle("checkout:public")).rejects.toMatchObject({
    code: "INVALID_RESPONSE",
    message: "The reply is too large (200).",
  });
  expect(closed).toBe(true);
  expect(sent).toBeLessThan(35);
});

it("lists immutable releases and preserves reviewed and stale revisions on publish or rollback", async () => {
  const preview = {
    expectedRegistryRevision: revision,
    manifestDigest: digest,
    checkpointCount: 1,
    entries: [],
    counts: { added: 0, updated: 0, removed: 0 },
  };
  const operation = {
    kind: "publish-skill",
    workflowId: "checkout",
    expectedVersion: 2,
    filesDigest: digest,
  } as const;
  const publications: unknown[] = [];
  const { fetch, calls } = fakeIntelligence({
    [`GET ${releases}`]: ({ url }) =>
      Response.json(
        url.searchParams.has("cursor")
          ? { items: [], nextCursor: null }
          : { items: [{ ...releaseIdentity, checkpointCount: 1 }], nextCursor: "next" },
      ),
    [`GET ${releases}/${releaseId}`]: () => Response.json(release),
    [`GET ${ROOT}/learning/release-head`]: () =>
      Response.json({ releaseId, registryRevision: revision }),
    [`GET ${ROOT}/learning/release-preview`]: ({ url }) => {
      expect(Object.fromEntries(url.searchParams)).toEqual({ ...operation, expectedVersion: "2" });
      return Response.json(preview);
    },
    [`POST ${releases}`]: ({ body, headers }) => {
      expect(headers.get("if-match")).toBeNull();
      publications.push({ body, key: headers.get("idempotency-key") });
      return headers.get("idempotency-key") === "publish-2"
        ? Response.json(release, { status: 201 })
        : Response.json({ code: "SKILL_REGISTRY_STALE" }, { status: 409 });
    },
  });
  const learning = createLearningSdk({ ...credentials, fetch });
  expect(await learning.releases.head()).toEqual({ releaseId, registryRevision: revision });
  expect(await learning.releases.get(releaseId)).toEqual(release);
  const pages: string[] = [];
  for await (const row of learning.releases.list({ limit: 3 })) pages.push(row.releaseId);
  expect(pages).toEqual([releaseId]);
  expect(
    calls
      .filter(({ url }) => url.pathname === releases)
      .map(({ url }) => url.searchParams.get("limit")),
  ).toEqual(["3", "3"]);
  expect(await learning.releases.preview(operation)).toEqual(preview);
  const preconditions = { expectedRegistryRevision: revision, reviewedManifestDigest: digest };
  expect(
    await learning.releases.publish(operation, { ...preconditions, idempotencyKey: "publish-2" }),
  ).toEqual(release);
  expect(
    await learning.releases.publish(operation, { ...preconditions, idempotencyKey: "publish-2" }),
  ).toEqual(release);
  const rollback = { kind: "rollback-project", releaseId: priorId } as const;
  await expect(
    learning.releases.rollback(rollback, { ...preconditions, idempotencyKey: "rollback-1" }),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    status: 409,
  });
  expect(publications).toEqual([
    { body: { ...preconditions, operation }, key: "publish-2" },
    { body: { ...preconditions, operation }, key: "publish-2" },
    { body: { ...preconditions, operation: rollback }, key: "rollback-1" },
  ]);
});

it("uses independent resource versions for settings and destination writes", async () => {
  const values = { autoAcceptWorkflows: true, autoPublishSkills: false };
  const config = { version: 0, mode: null, targetKind: null, releaseId: null };
  const active = { mode: "pin", version: 1, targetKind: "runtime", release };
  const { fetch, calls } = fakeIntelligence({
    [`GET ${settings}`]: () => Response.json({ ...values, version: 0 }),
    [`PUT ${settings}`]: ({ body, headers }) => {
      expect(body).toEqual(values);
      expect(headers.get("idempotency-key")).toBe(
        headers.get("if-match") === '"3"' ? "settings-3" : "settings-0",
      );
      return headers.get("if-match") === '"3"'
        ? Response.json({ ...values, version: 4 })
        : Response.json({ code: "LEARNING_VERSION_CONFLICT" }, { status: 412 });
    },
    [`GET ${destination}`]: () => Response.json(active),
    [`GET ${destination}/config`]: () => Response.json(config),
    [`GET ${destination}/history`]: () => Response.json({ items: [config], nextCursor: null }),
    [`PUT ${destination}`]: ({ body, headers }) => {
      const mode = (body as { mode: string }).mode;
      expect(headers.get("if-match")).toBe(mode === "revoked" ? '"1"' : '"0"');
      expect(body).toEqual({ mode, releaseId, targetKind: "runtime" });
      return mode === "pin"
        ? Response.json(active)
        : mode === "follow"
          ? Response.json({ code: "LEARNING_VERSION_CONFLICT" }, { status: 412 })
          : Response.json({ mode, version: 2, targetKind: "runtime", release: null });
    },
    [`GET ${destination}/bundle`]: ({ headers }) => {
      expect(headers.get("if-none-match")).toBe(etag);
      return new Response(null, {
        status: 304,
        headers: bundleHeaders("x-learning-registry-revision"),
      });
    },
    [`GET ${releases}/${releaseId}/plugin`]: ({ url, headers }) => {
      expect(url.searchParams.get("target")).toBe("claude");
      return headers.get("if-none-match") === etag
        ? new Response(null, { status: 304 })
        : new Response(zipBody, {
            headers: {
              "content-type": "application/zip",
              etag,
              "content-disposition": 'attachment; filename="learning-checkout-claude-1.zip"',
            },
          });
    },
  });
  const learning = createLearningSdk({ ...credentials, fetch });
  expect(await learning.settings.get()).toEqual({ ...values, version: 0 });
  await expect(
    learning.settings.update(values, { idempotencyKey: "settings-0", expectedVersion: 0 }),
  ).rejects.toMatchObject({ status: 412 });
  expect(
    await learning.settings.update(values, { idempotencyKey: "settings-3", expectedVersion: 3 }),
  ).toEqual({ ...values, version: 4 });
  expect(await learning.destinations.get("checkout", "checkout:public")).toEqual(active);
  expect(await learning.destinations.getConfig("checkout", "checkout:public")).toEqual(config);
  expect((await learning.destinations.listHistory("checkout", "checkout:public")).items).toEqual([
    config,
  ]);
  const options = { targetKind: "runtime", expectedVersion: 0 } as const;
  expect(
    await learning.destinations.pin("checkout", "checkout:public", releaseId, {
      ...options,
      idempotencyKey: "pin",
    }),
  ).toEqual(active);
  await expect(
    learning.destinations.follow("checkout", "checkout:public", releaseId, {
      ...options,
      idempotencyKey: "follow",
    }),
  ).rejects.toMatchObject({ code: "CONFLICT", status: 412 });
  expect(
    await learning.destinations.downloadBundle("checkout", "checkout:public", {
      ifNoneMatch: etag,
    }),
  ).toEqual({
    status: "not-modified",
    etag,
    releaseId,
    registryRevision: revision,
  });
  expect(
    await learning.destinations.revoke("checkout", "checkout:public", releaseId, {
      ...options,
      expectedVersion: 1,
      idempotencyKey: "revoke",
    }),
  ).toMatchObject({ mode: "revoked", release: null });
  expect(await learning.releases.downloadPlugin(releaseId, "claude")).toEqual({
    status: "downloaded",
    etag,
    bytes: zip,
    fileName: "learning-checkout-claude-1.zip",
  });
  expect(
    await learning.releases.downloadPlugin(releaseId, "claude", { ifNoneMatch: etag }),
  ).toEqual({ status: "not-modified", etag });
  const before = calls.length;
  const runtimeOnly = createLearningSdk({ apiKey: "project", fetch });
  expect(() => runtimeOnly.settings.get()).toThrow(expect.objectContaining({ code: "FORBIDDEN" }));
  expect(calls).toHaveLength(before);
});
