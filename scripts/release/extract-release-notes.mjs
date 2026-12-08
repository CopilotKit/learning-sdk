// Writes the CHANGELOG.md section for one version to release-notes.md, as the GitHub Release body.
// It never fails: the packages are already published when it runs, so a missing section must not
// stop the tag or the release. It warns instead.
//
// Usage: node scripts/release/extract-release-notes.mjs <version>
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { args, CHANGELOG, changelogSection, ROOT } from "./lib.mjs";

const [version] = args()._;
let body = null;
try {
  body = changelogSection(readFileSync(join(ROOT, CHANGELOG), "utf8"), version);
} catch (error) {
  console.log(`::warning::Cannot read ${CHANGELOG}: ${error.message}`);
}
if (!body) {
  console.log(`::warning::${CHANGELOG} has no section for ${version}. The release has no notes.`);
  body = `Release v${version}`;
}
writeFileSync(join(ROOT, "release-notes.md"), `${body}\n`);
