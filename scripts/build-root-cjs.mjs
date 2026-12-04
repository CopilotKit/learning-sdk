import { copyFile } from "node:fs/promises";
import { build } from "esbuild";

// The previously published root has one dependency-free function. Emit the same
// function and declaration for CommonJS consumers, including older Node loaders.
await build({
  entryPoints: ["src/capture/event.ts"],
  outfile: "dist/index.cjs",
  format: "cjs",
  platform: "neutral",
  target: "es2020",
});
await copyFile("dist/capture/event.d.ts", "dist/index.d.cts");
