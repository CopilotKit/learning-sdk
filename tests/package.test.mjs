import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

const root = new URL("../", import.meta.url);

test("built package resolves every advertised entry point", async () => {
  assert.ok(existsSync(new URL("package.json", root)), "npm package manifest");
  const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  assert.equal(pkg.name, "learning-sdk");
  assert.equal(pkg.exports["."].require, undefined, "ESM only");
  assert.equal(pkg.dependencies.effect, undefined);
  assert.equal(pkg.dependencies.xstate, undefined);
  const { parseTrajectoryEvent } = await import("learning-sdk");
  const event = { type: "CUSTOM", name: "task.saved", timestamp: 1, value: { saved: true } };
  assert.deepEqual(parseTrajectoryEvent(event), event);
  for (const [path, method] of [
    ["/capture", "createTrajectoryCapture"],
    ["/capture/server", "createTrajectoryGrantIssuer"],
    ["/atif", "ingestAtif"],
    ["/evidence/server", "createEvidenceClient"],
    ["/learning/server", "createLearningClient"],
  ]) {
    assert.equal(typeof (await import(`learning-sdk${path}`))[method], "function", path);
  }
  const atif = await import("learning-sdk/atif");
  assert.equal(typeof atif.parseAtifBundle, "function");
  assert.equal(atif.AtifBundleSchema, undefined, "plain types and parse functions only");
});
