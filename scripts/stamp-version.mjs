import { readFile, writeFile } from "node:fs/promises";

// Put the package.json version into the built header module, so there is one source of truth.
const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const file = new URL("../dist/sdk-header.js", import.meta.url);
const source = await readFile(file, "utf8");
const stamped = source.replaceAll("__LEARNING_SDK_VERSION__", JSON.stringify(version));
if (
  source.split("__LEARNING_SDK_VERSION__").length !== 2 ||
  /__LEARNING_SDK_VERSION__/.test(stamped)
)
  throw new Error("Expected one version placeholder in dist/sdk-header.js");
await writeFile(file, stamped);
