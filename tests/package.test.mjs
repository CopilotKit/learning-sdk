import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import "../packages/ag-ui/tests/restart.test.mjs";

const manifest = (name) =>
  JSON.parse(readFileSync(new URL(`../packages/${name}/package.json`, import.meta.url), "utf8"));

test("every package is ESM only, side-effect free and published publicly", () => {
  for (const name of [
    "ag-ui",
    "core",
    "server",
    "browser",
    "atif",
    "learning-sdk",
    "react",
    "vue",
    "angular",
  ]) {
    const pkg = manifest(name);
    assert.equal(pkg.type, "module", name);
    assert.equal(pkg.sideEffects, false, name);
    assert.equal(pkg.publishConfig.access, "public", name);
    assert.equal(pkg.version, manifest("learning-sdk").version, `${name} shares the version`);
    for (const target of Object.values(pkg.exports)) assert.equal(target.require, undefined);
  }
  assert.equal(manifest("learning-sdk").name, "learning-sdk");
  assert.equal(manifest("server").name, "@learning-sdk/server");
});

test("the umbrella package exposes the server SDK at its root and capture at /browser", async () => {
  const root = await import("../packages/learning-sdk/dist/index.js");
  assert.equal(typeof root.createLearningSdk, "function");
  assert.equal(typeof root.ingestAtif, "function");
  assert.equal(typeof root.LearningError, "function");
  assert.equal(root.createCapture, undefined, "no browser capture at the root");
  const browser = await import("../packages/learning-sdk/dist/browser.js");
  assert.equal(typeof browser.createCapture, "function");
  assert.equal(browser.createLearningSdk, undefined, "no server code in the browser entry");
  // One LearningError class across packages, so instanceof works everywhere.
  assert.equal(root.LearningError, browser.LearningError);
});

test("internal helpers stay off the public entry points", async () => {
  const core = await import("../packages/core/dist/index.js");
  for (const name of ["readBoundedJson", "parseBoundedJson", "createHttp", "decodeCaptureToken"])
    assert.equal(core[name], undefined, name);
});

test("frameworks are peers and the React entry preserves the client directive", () => {
  for (const [name, peer] of [
    ["react", "react"],
    ["vue", "vue"],
    ["angular", "@angular/core"],
  ]) {
    const pkg = manifest(name);
    assert.equal(typeof pkg.peerDependencies[peer], "string", name);
    assert.equal(pkg.dependencies[peer], undefined, name);
  }
  const react = readFileSync(new URL("../packages/react/dist/index.js", import.meta.url), "utf8");
  assert.match(react, /^"use client";/u);
});
