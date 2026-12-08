import assert from "node:assert/strict";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";

const entry = new URL("../packages/browser/dist/index.js", import.meta.url).pathname;

test("the browser bundle stays under 10 KB gzipped", async () => {
  const { outputFiles } = await build({
    entryPoints: [entry],
    bundle: true,
    minify: true,
    format: "esm",
    platform: "browser",
    write: false,
  });
  const [file] = outputFiles;
  assert.ok(file);
  const gzip = gzipSync(file.contents).length;
  console.log(`browser bundle: ${file.contents.length} B minified, ${gzip} B gzipped`);
  assert.ok(gzip < 10 * 1024, `${gzip} B gzipped is over 10 KB`);
});

test("the browser bundle has no Node, validation or server code", async () => {
  const { outputFiles, metafile } = await build({
    entryPoints: [entry],
    bundle: true,
    format: "esm",
    platform: "browser",
    write: false,
    metafile: true,
  });
  const inputs = Object.keys(metafile.inputs).join("\n");
  for (const forbidden of [
    "zod",
    "fflate",
    "packages/server",
    "packages/atif",
    "@copilotkit/learning",
    "node:",
  ])
    assert.ok(!inputs.includes(forbidden), `bundle includes ${forbidden}`);
  assert.ok(outputFiles[0]);
});
