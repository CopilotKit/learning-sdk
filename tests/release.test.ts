import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  addChangelogSection,
  assertVersionsAgree,
  bumpVersion,
  changelogSection,
  compareVersions,
  isReleasePush,
  isStable,
  NPM_PACKAGES,
  pythonVersion,
  readJson,
  releaseChangelog,
  sdkVersion,
} from "../scripts/release/lib.mjs";

describe("bumpVersion", () => {
  it("bumps each level and resets the lower ones", () => {
    expect(bumpVersion("0.1.9", "patch")).toBe("0.1.10");
    expect(bumpVersion("0.1.9", "minor")).toBe("0.2.0");
    expect(bumpVersion("0.1.9", "major")).toBe("1.0.0");
  });

  it("refuses a prerelease and an unknown level", () => {
    expect(() => bumpVersion("0.2.0-canary.1", "patch")).toThrow(/stable/);
    expect(() => bumpVersion("0.2.0", "huge")).toThrow(/Unknown bump/);
  });
});

describe("isStable", () => {
  it("accepts X.Y.Z only", () => {
    expect(isStable("1.2.3")).toBe(true);
    expect(isStable("1.2.4-canary.7.g1a2b3c4")).toBe(false);
  });
});

describe("isReleasePush", () => {
  const notes = "# Changelog\n\n## 0.2.0\n\n- New.\n\n## 0.1.0\n\n- First.\n";

  it("compares versions by number, not by text", () => {
    expect(compareVersions("0.10.0", "0.9.0")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("0.1.9", "0.2.0")).toBeLessThan(0);
  });

  it("releases a raised stable version that has a changelog section", () => {
    expect(isReleasePush("0.1.0", "0.2.0", notes)).toBe(true);
    expect(isReleasePush("0.0.0", "0.1.0", notes)).toBe(true);
  });

  it("does not release a reset, a revert, an unchanged version or a prerelease", () => {
    expect(isReleasePush("0.1.0", "0.0.0", notes)).toBe(false);
    expect(isReleasePush("0.2.0", "0.1.0", notes)).toBe(false);
    expect(isReleasePush("0.2.0", "0.2.0", notes)).toBe(false);
    expect(isReleasePush("0.1.0", "0.2.0-canary.1", notes)).toBe(false);
  });

  it("does not release a version without notes", () => {
    expect(isReleasePush("0.2.0", "0.3.0", notes)).toBe(false);
  });
});

describe("changelog sections", () => {
  const text = "# Changelog\n\nIntro.\n\n## 0.2.0\n\n- New.\n\n## 0.1.0\n\n- First.\n";

  it("reads one section without its heading or the next section", () => {
    expect(changelogSection(text, "0.2.0")).toBe("- New.");
    expect(changelogSection(text, "0.1.0")).toBe("- First.");
    expect(changelogSection(text, "9.9.9")).toBeNull();
  });

  it("adds the newest section above the older ones", () => {
    const next = addChangelogSection(text, "0.3.0", "- Newer.");
    expect(next.indexOf("## 0.3.0")).toBeLessThan(next.indexOf("## 0.2.0"));
    expect(next.startsWith("# Changelog\n\nIntro.\n\n## 0.3.0\n\n- Newer.\n\n## 0.2.0")).toBe(true);
    expect(changelogSection(next, "0.3.0")).toBe("- Newer.");
  });

  it("adds a section to a changelog that has none", () => {
    expect(addChangelogSection("# Changelog\n", "0.1.0", "- First.")).toBe(
      "# Changelog\n\n## 0.1.0\n\n- First.\n",
    );
  });

  it("refuses a version that already has a section", () => {
    expect(() => addChangelogSection(text, "0.2.0", "- Again.")).toThrow(/already/);
  });
});

describe("releaseChangelog", () => {
  const draft = "- feat: drafted.";

  it("turns the Unreleased notes into the version's section", () => {
    const text = "# Changelog\n\nIntro.\n\n## Unreleased\n\n- Written.\n\n## 0.1.0\n\n- First.\n";
    const next = releaseChangelog(text, "0.2.0", draft);
    expect(next).toBe("# Changelog\n\nIntro.\n\n## 0.2.0\n\n- Written.\n\n## 0.1.0\n\n- First.\n");
    expect(changelogSection(next, "Unreleased")).toBeNull();
  });

  it("uses the draft for an empty Unreleased section, or adds one without it", () => {
    expect(releaseChangelog("# Changelog\n\n## Unreleased\n", "0.1.0", draft)).toBe(
      "# Changelog\n\n## 0.1.0\n\n- feat: drafted.\n",
    );
    expect(releaseChangelog("# Changelog\n\n## 0.1.0\n\n- First.\n", "0.2.0", draft)).toBe(
      "# Changelog\n\n## 0.2.0\n\n- feat: drafted.\n\n## 0.1.0\n\n- First.\n",
    );
  });

  it("refuses a version that already has a section", () => {
    expect(() =>
      releaseChangelog("# Changelog\n\n## Unreleased\n\n- x\n\n## 0.2.0\n\n- y\n", "0.2.0", draft),
    ).toThrow(/already/);
  });
});

describe("the repository", () => {
  it("keeps every package and the Python project at one version", () => {
    expect(assertVersionsAgree()).toBe(readJson("package.json").version);
  });

  it("keeps the JavaScript SDK_VERSION constant at the package version", () => {
    expect(sdkVersion()).toBe(readJson("packages/core/package.json").version);
    expect(sdkVersion('export const SDK_VERSION = "1.2.3-canary.4";\n')).toBe("1.2.3-canary.4");
    expect(() => sdkVersion("export const VERSION = 1;\n")).toThrow(/SDK_VERSION/);
  });

  it("publishes every public workspace package, dependencies first", () => {
    const names = NPM_PACKAGES.map((p) => p.name);
    for (const [index, p] of NPM_PACKAGES.entries()) {
      const manifest = readJson(`${p.dir}/package.json`);
      expect(manifest.name).toBe(p.name);
      expect(manifest.publishConfig?.access).toBe("public");
      for (const dependency of Object.keys(manifest.dependencies ?? {})) {
        if (names.includes(dependency)) expect(names.indexOf(dependency)).toBeLessThan(index);
      }
    }
    const workspace = execFileSync("pnpm", ["-r", "ls", "--depth", "-1", "--json"], {
      encoding: "utf8",
    });
    const published = JSON.parse(workspace)
      .filter((p: { private?: boolean }) => !p.private)
      .map((p: { name: string }) => p.name)
      .sort();
    expect(published).toEqual([...names].sort());
  });

  it("has release notes for the current version, or for the next one under Unreleased", () => {
    const text = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
    const version = readJson("package.json").version;
    const notes =
      version === "0.0.0" ? changelogSection(text, "Unreleased") : changelogSection(text, version);
    expect(notes).toBeTruthy();
  });

  it("reads the Python version", () => {
    expect(pythonVersion('[project]\nname = "x"\nversion = "1.2.3"\n')).toBe("1.2.3");
  });
});
