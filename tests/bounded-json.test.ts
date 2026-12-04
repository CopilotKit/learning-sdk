import { expect, it } from "vitest";
import { BoundedJsonError, readBoundedJson } from "../src/bounded-json";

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
const reason = (promise: Promise<unknown>) =>
  promise.then(
    () => "read",
    (error: unknown) => (error instanceof BoundedJsonError ? error.reason : "other"),
  );

it("parses JSON across chunks within the limit", async () => {
  expect(await readBoundedJson(body('{"a":', '"é"}'), 64)).toEqual({ a: "é" });
});

it("refuses a body over the limit, broken UTF-8, bad JSON, no body, or an abort", async () => {
  expect(await reason(readBoundedJson(body("[", "1".repeat(64), "]"), 16))).toBe("too_large");
  expect(await reason(readBoundedJson(body(new Uint8Array([0x22, 0xff, 0x22])), 16))).toBe(
    "invalid_utf8",
  );
  expect(await reason(readBoundedJson(body("{"), 16))).toBe("invalid_json");
  expect(await reason(readBoundedJson(new Response(null), 16))).toBe("empty");
  const controller = new AbortController();
  controller.abort();
  expect(await reason(readBoundedJson(body("{}"), 16, controller.signal))).toBe("aborted");
});
