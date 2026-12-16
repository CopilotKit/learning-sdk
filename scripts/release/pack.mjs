// Packs every npm package into one folder, in publish order. `pnpm pack` replaces each
// `workspace:*` dependency with the exact version, so the tarballs are what npm receives.
//
// Usage: node scripts/release/pack.mjs --out <dir> [--canary <suffix>]
//   --canary  first sets every package to <next patch>-canary.<suffix>. npm only: PyPI gets no canary.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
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
  // The build ran before the version changed: rebuild core so its X-Learning-SDK header carries
  // the canary version.
  execFileSync("pnpm", ["--filter", "@learning-sdk/core", "build"], {
    cwd: ROOT,
    stdio: "inherit",
  });
}
// A package that reports a version other than its own would mislabel its requests.
const built = readFileSync(join(ROOT, "packages/core/dist/version.js"), "utf8");
if (!built.includes(`"${currentVersion()}"`)) {
  throw new Error(`packages/core/dist/version.js does not hold ${currentVersion()}. Build first.`);
}

for (const p of NPM_PACKAGES) {
  execFileSync("pnpm", ["pack", "--pack-destination", out], {
    cwd: join(ROOT, p.dir),
    stdio: "inherit",
  });
}
output("version", currentVersion());
