// The build replaces this with the package.json version (scripts/stamp-version.mjs).
// Tests get the same value from vitest.config.ts.
declare const __LEARNING_SDK_VERSION__: string;

/** Names the SDK and its runtime on each request, for Intelligence ingest telemetry. */
export const SDK_HEADER = "X-Learning-SDK";

export interface SdkRuntime {
  name: "node" | "bun" | "deno" | "browser";
  version?: string;
}

interface RuntimeGlobals {
  Deno?: { version?: { deno?: unknown } };
  Bun?: { version?: unknown };
  process?: { versions?: { node?: unknown } };
  window?: unknown;
  document?: unknown;
}

// Header values stay ASCII tokens of bounded length, whatever the host reports.
const token = (value: unknown) =>
  typeof value === "string" ? value.replace(/[^A-Za-z0-9._+-]/g, "").slice(0, 32) : "";

export function detectRuntime(
  globals: RuntimeGlobals = globalThis as RuntimeGlobals,
): SdkRuntime | undefined {
  // Deno and Bun also expose process.versions.node, so check them first.
  if (globals.Deno) return { name: "deno", version: token(globals.Deno.version?.deno) };
  if (globals.Bun) return { name: "bun", version: token(globals.Bun.version) };
  const node = token(globals.process?.versions?.node);
  if (node) return { name: "node", version: node };
  if (globals.window !== undefined && globals.document !== undefined) return { name: "browser" };
  return undefined;
}

export function sdkHeaderValue(version: string, runtime: SdkRuntime | undefined): string {
  const sdk = `learning-sdk-js/${token(version) || "unknown"}`;
  if (!runtime) return sdk;
  const runtimeVersion = token(runtime.version);
  return `${sdk} (${runtimeVersion ? `${runtime.name}/${runtimeVersion}` : runtime.name})`;
}

let cached: string | undefined;

export function sdkHeader(): string {
  cached ??= sdkHeaderValue(__LEARNING_SDK_VERSION__, detectRuntime());
  return cached;
}
