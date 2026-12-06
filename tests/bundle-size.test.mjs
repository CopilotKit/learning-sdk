import assert from "node:assert/strict";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";

const bundle = async (entry) => {
  const { outputFiles } = await build({
    entryPoints: [new URL(entry, import.meta.url).pathname],
    bundle: true,
    minify: true,
    format: "esm",
    platform: "browser",
    write: false,
  });
  const [file] = outputFiles;
  assert.ok(file);
  return { raw: file.contents.length, gzip: gzipSync(file.contents).length };
};

test("the browser capture bundle stays under 20 KB gzipped", async () => {
  const { raw, gzip } = await bundle("../src/capture/index.ts");
  console.log(`browser capture bundle: ${raw} B minified, ${gzip} B gzipped`);
  assert.ok(gzip < 20 * 1024, `${gzip} B gzipped is over 20 KB`);
});

test("the browser capture bundle includes no server-only or validation library code", async () => {
  const { outputFiles } = await build({
    entryPoints: [new URL("../src/capture/index.ts", import.meta.url).pathname],
    bundle: true,
    format: "esm",
    platform: "browser",
    write: false,
    metafile: false,
  });
  const text = new TextDecoder().decode(outputFiles[0]?.contents);
  for (const forbidden of ["node_modules/zod", "node_modules/effect", "node_modules/xstate"])
    assert.ok(!text.includes(forbidden), `bundle includes ${forbidden}`);
});
