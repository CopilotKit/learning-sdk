import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

const root = new URL("../", import.meta.url);

test("built package resolves every advertised entry point", async () => {
  assert.ok(existsSync(new URL("package.json", root)), "npm package manifest");
  const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  assert.equal(pkg.name, "learning-sdk");
  const { parseTrajectoryEvent } = await import("learning-sdk");
  const event = { type: "CUSTOM", name: "task.saved", timestamp: 1, value: { saved: true } };
  assert.deepEqual(parseTrajectoryEvent(event), event);
  for (const [path, method] of [
    ["/capture", "createTrajectoryCapture"],
    ["/capture/server", "createTrajectoryGrantIssuer"],
    ["/atif", "ingestAtif"],
    ["/evidence/server", "createEvidenceSubmitter"],
  ]) {
    assert.equal(typeof (await import(`learning-sdk${path}`))[method], "function", path);
  }
});

test("built package names its package.json version on every Intelligence request", async () => {
  const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  const expected = `learning-sdk-js/${pkg.version} (node/${process.versions.node})`;
  const seen = [];
  const fetch = async (_url, init) => {
    seen.push(new Headers(init.headers).get("x-learning-sdk"));
    return Response.json({ code: "NOPE" }, { status: 400 });
  };
  const appApiUrl = "https://app.example";
  const { createEvidenceSubmitter } = await import("learning-sdk/evidence/server");
  const { createTrajectoryGrantIssuer } = await import("learning-sdk/capture/server");
  const submit = createEvidenceSubmitter({
    appApiUrl,
    organizationId: "org",
    projectId: "42",
    apiKey: "key",
    fetch,
  });
  const batch = {
    sourceId: "s",
    batchId: "b",
    trajectoryId: "t",
    appUserId: "u",
    format: "ag-ui",
    content: "[]",
  };
  await assert.rejects(submit(batch));
  const issue = createTrajectoryGrantIssuer({
    appApiUrl,
    gatewayUrl: "wss://gw.example/client",
    apiKey: "key",
    fetch,
  });
  await assert.rejects(
    issue({ trajectoryId: "92f19764-39bd-490a-81b9-93ef810a7012", appUserId: "u" }),
  );
  assert.deepEqual(seen, [expected, expected]);
});
