// Shared helpers for the release scripts. Every package in this repository releases together at
// one version: the npm packages, the private workspace root and the Python distribution.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

// Publish order: a package comes after every package it depends on, so a failed run never
// leaves a published package that points at an unpublished one.
export const NPM_PACKAGES = [
  { name: "@learning-sdk/core", dir: "packages/core" },
  { name: "@learning-sdk/atif", dir: "packages/atif" },
  { name: "@learning-sdk/browser", dir: "packages/browser" },
  { name: "@learning-sdk/react", dir: "packages/react" },
  { name: "@learning-sdk/vue", dir: "packages/vue" },
  { name: "@learning-sdk/angular", dir: "packages/angular" },
  { name: "@learning-sdk/server", dir: "packages/server" },
  { name: "@learning-sdk/ag-ui", dir: "packages/ag-ui" },
  { name: "learning-sdk", dir: "packages/learning-sdk" },
];

export const PYTHON_NAME = "learning-sdk";
export const PYPROJECT = "python/pyproject.toml";
export const CHANGELOG = "CHANGELOG.md";
// The version the JavaScript SDK reports in its X-Learning-SDK request header.
export const SDK_VERSION_FILE = "packages/core/src/version.ts";

const STABLE = /^(\d+)\.(\d+)\.(\d+)$/;

export function bumpVersion(version, bump) {
  const match = STABLE.exec(version);
  if (!match) throw new Error(`Cannot bump "${version}": expected a stable X.Y.Z version.`);
  const [major, minor, patch] = match.slice(1).map(Number);
  if (bump === "major") return `${major + 1}.0.0`;
  if (bump === "minor") return `${major}.${minor + 1}.0`;
  if (bump === "patch") return `${major}.${minor}.${patch + 1}`;
  throw new Error(`Unknown bump "${bump}": use patch, minor or major.`);
}

export function isStable(version) {
  return STABLE.test(version);
}

// Compares two stable versions: negative, zero or positive.
export function compareVersions(a, b) {
  const [x, y] = [a, b].map((v) => {
    const match = STABLE.exec(v);
    if (!match) throw new Error(`"${v}" is not a stable X.Y.Z version.`);
    return match.slice(1).map(Number);
  });
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

// Whether a push that moves the version from `before` to `after` is a release: the new version is
// stable, above 0.0.0, higher than before, and CHANGELOG.md has its section. A revert, a reset or
// a prerelease string on main is not a release.
export function isReleasePush(before, after, changelog) {
  if (!isStable(after) || after === "0.0.0") return false;
  if (isStable(before) && compareVersions(after, before) <= 0) return false;
  return changelogSection(changelog, after) !== null;
}

export function readJson(path) {
  return JSON.parse(readFileSync(join(ROOT, path), "utf8"));
}

function writeJson(path, value) {
  writeFileSync(join(ROOT, path), `${JSON.stringify(value, null, 2)}\n`);
}

export function currentVersion() {
  return readJson("package.json").version;
}

const SDK_VERSION_LINE = /^export const SDK_VERSION = "([^"]*)";$/m;

export function sdkVersion(text = readFileSync(join(ROOT, SDK_VERSION_FILE), "utf8")) {
  const match = SDK_VERSION_LINE.exec(text);
  if (!match) throw new Error(`${SDK_VERSION_FILE} has no SDK_VERSION line.`);
  return match[1];
}

export function pythonVersion(text = readFileSync(join(ROOT, PYPROJECT), "utf8")) {
  const match = /^version = "([^"]+)"$/m.exec(text);
  if (!match) throw new Error(`${PYPROJECT} has no version line.`);
  return match[1];
}

// Writes `version` into the root manifest, every npm package, the JavaScript SDK_VERSION constant
// and the Python project. The npm
// version may carry a prerelease suffix. The Python project is left alone in that case, because
// a canary goes to npm only.
export function setVersion(version) {
  for (const path of ["package.json", ...NPM_PACKAGES.map((p) => `${p.dir}/package.json`)]) {
    const manifest = readJson(path);
    manifest.version = version;
    writeJson(path, manifest);
  }
  const sdk = join(ROOT, SDK_VERSION_FILE);
  writeFileSync(
    sdk,
    readFileSync(sdk, "utf8").replace(SDK_VERSION_LINE, `export const SDK_VERSION = "${version}";`),
  );
  if (isStable(version)) {
    const path = join(ROOT, PYPROJECT);
    const text = readFileSync(path, "utf8");
    writeFileSync(path, text.replace(/^version = "[^"]+"$/m, `version = "${version}"`));
  }
}

// Every version must match before a release starts: one drifted manifest would ship a set of
// packages that do not agree on their own version.
export function assertVersionsAgree() {
  const version = currentVersion();
  const drift = NPM_PACKAGES.map((p) => [p.name, readJson(`${p.dir}/package.json`).version])
    .concat([
      [`${PYTHON_NAME} (Python)`, pythonVersion()],
      [SDK_VERSION_FILE, sdkVersion()],
    ])
    .filter(([, v]) => v !== version);
  if (drift.length > 0) {
    const list = drift.map(([name, v]) => `${name}@${v}`).join(", ");
    throw new Error(`Versions disagree with the root ${version}: ${list}.`);
  }
  return version;
}

// Returns the section of the changelog for `version`, without its heading.
export function changelogSection(text, version) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.trim() === `## ${version}`);
  if (start === -1) return null;
  let end = lines.findIndex((line, i) => i > start && line.startsWith("## "));
  if (end === -1) end = lines.length;
  return lines
    .slice(start + 1, end)
    .join("\n")
    .trim();
}

// Puts a new section directly below the title of the changelog.
export function addChangelogSection(text, version, body) {
  if (changelogSection(text, version) !== null) {
    throw new Error(`${CHANGELOG} already has a section for ${version}.`);
  }
  const section = `## ${version}\n\n${body.trim()}\n`;
  const firstSection = text.indexOf("\n## ");
  if (firstSection === -1) return `${text.trimEnd()}\n\n${section}`;
  return `${text.slice(0, firstSection + 1)}${section}\n${text.slice(firstSection + 1)}`;
}

export const UNRELEASED = "Unreleased";

// Turns the "## Unreleased" section into the section for `version`. The notes written there win
// over the drafted ones. Without an Unreleased section, it adds the drafted section.
export function releaseChangelog(text, version, draft) {
  const written = changelogSection(text, UNRELEASED);
  if (written === null) return addChangelogSection(text, version, draft);
  if (changelogSection(text, version) !== null) {
    throw new Error(`${CHANGELOG} already has a section for ${version}.`);
  }
  const body = written || draft.trim();
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.trim() === `## ${UNRELEASED}`);
  let end = lines.findIndex((line, i) => i > start && line.startsWith("## "));
  if (end === -1) end = lines.length;
  const section = [`## ${version}`, "", body, ""];
  return [...lines.slice(0, start), ...section, ...lines.slice(end)]
    .join("\n")
    .replace(/\n*$/, "\n");
}

export function output(name, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  console.log(`${name}=${value}`);
}

export function args(argv = process.argv.slice(2)) {
  const result = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) result._.push(arg);
    else if (argv[i + 1] === undefined || argv[i + 1].startsWith("--")) result[arg.slice(2)] = true;
    else result[arg.slice(2)] = argv[++i];
  }
  return result;
}
