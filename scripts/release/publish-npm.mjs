// Publishes the packed npm tarballs with OIDC trusted publishing. It needs no npm token: the
// pinned npm exchanges the GitHub Actions OIDC token (id-token: write) for a publish credential.
// The trusted publisher record of each package on npmjs.com names this repository,
// publish-release.yml and the `npm` environment.
//
// Usage: node scripts/release/publish-npm.mjs --dir <tarballs> --version <version> --tag <latest|canary> [--dry-run]
//
// It skips a package that npm already has at this version, so a failed run can run again.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { args, isStable, NPM_PACKAGES, output } from "./lib.mjs";

// npm 11.5.1 is the first release with OIDC trusted publishing. A pinned version keeps every
// publish on a known npm, whatever Node ships.
export const NPM_PUBLISH_VERSION = "11.15.0";

function run(command, argv) {
  const result = spawnSync(command, argv, { stdio: "inherit" });
  if (result.status !== 0) throw new Error(`${command} ${argv.join(" ")} exited ${result.status}.`);
}

// Installs the pinned npm into a throwaway prefix, so a local run never changes the global npm.
function pinnedNpm() {
  const prefix = mkdtempSync(join(tmpdir(), "learning-sdk-npm-"));
  run("npm", ["install", "--global", "--prefix", prefix, `npm@${NPM_PUBLISH_VERSION}`]);
  const bin = join(prefix, "bin", "npm");
  if (!existsSync(bin)) throw new Error(`npm@${NPM_PUBLISH_VERSION} did not install at ${bin}.`);
  return bin;
}

// The registry versions of a package, or [] when the package does not exist yet.
function publishedVersions(name) {
  const result = spawnSync("npm", ["view", name, "versions", "--json"], { encoding: "utf8" });
  if (result.status !== 0) {
    if (/E404/.test(result.stderr)) return [];
    throw new Error(`npm view ${name} failed: ${result.stderr.trim()}`);
  }
  const parsed = JSON.parse(result.stdout || "[]");
  return Array.isArray(parsed) ? parsed : [parsed];
}

const tarball = (name, version) => `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;

const options = args();
const { version, tag } = options;
const dir = resolve(options.dir ?? "");
if (typeof version !== "string" || typeof tag !== "string") {
  throw new Error("Pass --dir, --version and --tag.");
}
if (tag === "latest" && !isStable(version)) {
  throw new Error(`Refusing to publish ${version} as latest: it is a prerelease.`);
}
if (tag !== "latest" && isStable(version)) {
  throw new Error(`Refusing to publish the stable ${version} under the "${tag}" tag.`);
}

// Check every tarball before the first publish, so a missing file cannot stop a release halfway.
const plan = NPM_PACKAGES.map((p) => ({ ...p, file: join(dir, tarball(p.name, version)) }));
const missing = plan.filter((p) => !existsSync(p.file)).map((p) => p.file);
if (missing.length > 0) throw new Error(`Missing tarballs: ${missing.join(", ")}`);

const npm = options["dry-run"] ? "npm" : pinnedNpm();
for (const p of plan) {
  if (publishedVersions(p.name).includes(version)) {
    console.log(`Skip ${p.name}@${version}: npm already has it.`);
    continue;
  }
  const argv = ["publish", p.file, "--access", "public", "--tag", tag];
  if (options["dry-run"]) argv.push("--dry-run");
  console.log(`Publish ${p.name}@${version} (${tag})`);
  run(npm, argv);
}
output("version", version);
