import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { detectRuntime, sdkHeader, sdkHeaderValue } from "../src/sdk-header";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

it("names the SDK, the package.json version, and the Node runtime", () => {
  expect(sdkHeader()).toBe(`learning-sdk-js/${pkg.version} (node/${process.versions.node})`);
});

it.each([
  [
    { Deno: { version: { deno: "2.1.4" } }, process: { versions: { node: "20.0.0" } } },
    "deno/2.1.4",
  ],
  [{ Bun: { version: "1.2.3" }, process: { versions: { node: "22.6.0" } } }, "bun/1.2.3"],
  [{ process: { versions: { node: "22.14.0" } } }, "node/22.14.0"],
  [{ window: {}, document: {} }, "browser"],
])("detects the runtime from %o", (globals, expected) => {
  expect(sdkHeaderValue("1.2.3", detectRuntime(globals))).toBe(
    `learning-sdk-js/1.2.3 (${expected})`,
  );
});

it("omits an unknown runtime and keeps the value short and ASCII", () => {
  expect(sdkHeaderValue("1.2.3", detectRuntime({}))).toBe("learning-sdk-js/1.2.3");
  const hostile = sdkHeaderValue("9.9.9\r\nX-Evil: 1é".repeat(20), {
    name: "node",
    version: "1 (x)é".repeat(40),
  });
  expect(hostile).toMatch(
    /^learning-sdk-js\/[A-Za-z0-9._+-]{1,32} \(node\/[A-Za-z0-9._+-]{1,32}\)$/,
  );
  expect(hostile.length).toBeLessThanOrEqual(128);
});
