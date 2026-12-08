// Bumps every package to the next version and gives it a CHANGELOG.md section: the
// "## Unreleased" notes when they exist, otherwise a draft from the commit subjects.
// The "release / create-pr" workflow runs it and opens the release pull request.
//
// Usage: node scripts/release/prepare-release.mjs --bump <patch|minor|major> [--dry-run]
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  args,
  assertVersionsAgree,
  bumpVersion,
  CHANGELOG,
  output,
  ROOT,
  releaseChangelog,
  setVersion,
} from "./lib.mjs";

const git = (...argv) =>
  execFileSync("git", argv, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();

// The commit subjects since the last release tag, as a first draft of the notes. The release
// pull request is where a person edits them.
function draftNotes() {
  let since = "";
  try {
    since = git("describe", "--tags", "--abbrev=0", "--match", "v[0-9]*");
  } catch {
    // No release tag yet: the draft covers the whole history.
  }
  const range = since ? [`${since}..HEAD`] : ["HEAD"];
  const subjects = git("log", "--no-merges", "--format=%s", ...range)
    .split("\n")
    .filter((s) => s && !s.startsWith("chore: release"));
  return subjects.length > 0 ? subjects.map((s) => `- ${s}`).join("\n") : "- No changes recorded.";
}

const options = args();
const from = assertVersionsAgree();
const version = bumpVersion(from, options.bump);
const notes = draftNotes();

console.log(`Release ${from} -> ${version}\n\n${notes}\n`);
output("version", version);
output("changelog_path", CHANGELOG);

if (options["dry-run"]) {
  console.log("Dry run: no files changed.");
} else {
  setVersion(version);
  const path = join(ROOT, CHANGELOG);
  const text = existsSync(path) ? readFileSync(path, "utf8") : "# Changelog\n";
  writeFileSync(path, releaseChangelog(text, version, notes));
}
