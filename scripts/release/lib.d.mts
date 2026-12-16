// Types for lib.mjs, so the TypeScript tests can import it.
export const ROOT: string;
export const NPM_PACKAGES: ReadonlyArray<{ name: string; dir: string }>;
export const PYTHON_NAME: string;
export const PYPROJECT: string;
export const CHANGELOG: string;
export const SDK_VERSION_FILE: string;
export function bumpVersion(version: string, bump: string): string;
export function isStable(version: string): boolean;
export function compareVersions(a: string, b: string): number;
export function isReleasePush(before: string, after: string, changelog: string): boolean;
// biome-ignore lint/suspicious/noExplicitAny: a parsed JSON manifest.
export function readJson(path: string): any;
export function currentVersion(): string;
export function sdkVersion(text?: string): string;
export function pythonVersion(text?: string): string;
export function setVersion(version: string): void;
export function assertVersionsAgree(): string;
export function changelogSection(text: string, version: string): string | null;
export function addChangelogSection(text: string, version: string, body: string): string;
export const UNRELEASED: string;
export function releaseChangelog(text: string, version: string, draft: string): string;
export function output(name: string, value: string): void;
export function args(argv?: string[]): {
  _: string[];
  [option: string]: string | boolean | string[];
};
