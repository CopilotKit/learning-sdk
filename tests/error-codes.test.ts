import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { LearningError, learningErrorCodes } from "../src/errors";

const doc = readFileSync(new URL("../docs/ERROR-CODES.md", import.meta.url), "utf8");
const documented = [...doc.matchAll(/^\| `([A-Z_]+)` \|/gm)].map((match) => match[1]);

it("documents every code the SDK can raise, once, and no other", () => {
  expect([...documented].sort()).toEqual([...learningErrorCodes].sort());
  expect(new Set(documented).size).toBe(documented.length);
});

it("keeps the Python list a subset of the documented list", () => {
  const python = readFileSync(
    new URL("../python/src/learning_sdk/_errors.py", import.meta.url),
    "utf8",
  );
  const codes = [...python.matchAll(/^ {4}"([A-Z_]+)",$/gm)].map((match) => match[1]);
  expect(codes.length).toBeGreaterThan(10);
  for (const code of codes) expect(documented).toContain(code);
  // The table's last column says which codes Python raises.
  const marked = [...doc.matchAll(/^\| `([A-Z_]+)` \|.*\| yes \|$/gm)].map((match) => match[1]);
  expect([...codes].sort()).toEqual([...new Set(marked)].sort());
});

it("keeps a response body and credentials out of the message", () => {
  const error = new LearningError("REQUEST_REFUSED", { status: 403, serverCode: "SOURCE_REVOKED" });
  expect(error.message).toBe("REQUEST_REFUSED");
  expect(error).toMatchObject({ code: "REQUEST_REFUSED", status: 403, retryable: false });
  expect(new LearningError("INVALID_EVENT", { detail: "bad name" }).message).toBe(
    "INVALID_EVENT: bad name",
  );
});
