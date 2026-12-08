// Decides whether a push to main is a release: see isReleasePush. Prints "true" or "false".
//
// Usage: node scripts/release/plan.mjs <before commit> <after commit>
import { execFileSync } from "node:child_process";
import { args, isReleasePush, ROOT } from "./lib.mjs";

const show = (commit, path) =>
  execFileSync("git", ["show", `${commit}:${path}`], { cwd: ROOT, encoding: "utf8" });
const version = (commit) => JSON.parse(show(commit, "package.json")).version;

const [before, after] = args()._;
let changelog = "";
try {
  changelog = show(after, "CHANGELOG.md");
} catch {
  // No changelog at that commit: not a release.
}
console.log(isReleasePush(version(before), version(after), changelog) ? "true" : "false");
