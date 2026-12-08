// Packs every npm package into one folder, in publish order. `pnpm pack` replaces each
// `workspace:*` dependency with the exact version, so the tarballs are what npm receives.
//
// Usage: node scripts/release/pack.mjs --out <dir> [--canary <suffix>]
//   --canary  first sets every package to <next patch>-canary.<suffix>. npm only: PyPI gets no canary.
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  args,
  assertVersionsAgree,
  bumpVersion,
  currentVersion,
  NPM_PACKAGES,
  output,
  ROOT,
  setVersion,
} from "./lib.mjs";

const options = args();
if (typeof options.out !== "string") throw new Error("Pass --out <dir>.");
const out = resolve(options.out);
mkdirSync(out, { recursive: true });

assertVersionsAgree();
if (options.canary) {
  if (!/^[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*$/.test(options.canary)) {
    throw new Error(`Invalid canary suffix "${options.canary}".`);
  }
  setVersion(`${bumpVersion(currentVersion(), "patch")}-canary.${options.canary}`);
}

for (const p of NPM_PACKAGES) {
  execFileSync("pnpm", ["pack", "--pack-destination", out], {
    cwd: join(ROOT, p.dir),
    stdio: "inherit",
  });
}
output("version", currentVersion());
