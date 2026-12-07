import { LearningError } from "@learning-sdk/core";
import { isOversized, readBoundedJson } from "@learning-sdk/core/internal";
import { expect, it } from "vitest";

const body = (...parts: (string | Uint8Array)[]) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts)
          controller.enqueue(typeof part === "string" ? new TextEncoder().encode(part) : part);
        controller.close();
      },
    }),
  );
const code = (promise: Promise<unknown>) =>
  promise.then(
    () => "read",
    (error: unknown) => (error instanceof LearningError ? error.code : "other"),
  );

it("parses JSON across chunks within the limit", async () => {
  expect(await readBoundedJson(body('{"a":', '"é"}'), 64)).toEqual({ a: "é" });
});

it("refuses a body over the limit, broken UTF-8, bad JSON, no body, or an abort", async () => {
  const oversized = await readBoundedJson(body("[", "1".repeat(64), "]"), 16).catch((e) => e);
  expect(oversized).toMatchObject({ code: "INVALID_RESPONSE" });
  expect(isOversized(oversized)).toBe(true);
  expect(await code(readBoundedJson(body(new Uint8Array([0x22, 0xff, 0x22])), 16))).toBe(
    "INVALID_RESPONSE",
  );
  expect(await code(readBoundedJson(body("{"), 16))).toBe("INVALID_RESPONSE");
  expect(await code(readBoundedJson(new Response(null), 16))).toBe("INVALID_RESPONSE");
  const controller = new AbortController();
  controller.abort();
  expect(await code(readBoundedJson(body("{}"), 16, controller.signal))).toBe("ABORTED");
});
