import { unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
  ATIF_MAX_INPUT_BYTES,
  type AtifTrajectory,
  exportAtif,
  ingestAtif,
  parseAtifBundle,
  parseAtifTrajectory,
} from "../src/atif/index.js";

const encoder = new TextEncoder();
const json = (value: unknown) => encoder.encode(JSON.stringify(value));
const png = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aCWQAAAAASUVORK5CYII=",
  ),
  (byte) => byte.charCodeAt(0),
);
const result = { task_name: "contact-card", verifier_result: { rewards: { reward: 1 } } };

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Missing test fixture value.");
  return value;
}

function fixture(): AtifTrajectory {
  return {
    schema_version: "ATIF-v1.8",
    session_id: "cua-session",
    trajectory_id: "cua-document",
    agent: { name: "cua-agent", version: "1.0" },
    steps: [
      { step_id: 1, source: "user", message: "Compare the two contact cards." },
      {
        step_id: 2,
        source: "agent",
        timestamp: "2026-11-25T18:24:00Z",
        message: "",
        tool_calls: [
          { tool_call_id: "a", function_name: "contact.read", arguments: { index: 0 } },
          { tool_call_id: "b", function_name: "contact.read", arguments: { index: 1 } },
        ],
        observation: {
          results: [
            { source_call_id: "b", content: "Second contact" },
            {
              source_call_id: "a",
              content: [
                { type: "image", source: { path: "imgs/card.png", media_type: "image/png" } },
              ],
            },
          ],
        },
      },
    ],
  };
}

function cuaArchive(trajectory = fixture()) {
  return zipSync({
    "trajectory.json": json(trajectory),
    "result.json": json(result),
    "imgs/card.png": png,
    "run.log": encoder.encode("Incidental log data"),
  });
}

describe("ATIF v1.8 exchange", () => {
  it("raises one typed error, never a TypeError, for every kind of invalid input", () => {
    const refusals = [
      () => parseAtifTrajectory({ ...fixture(), schema_version: "ATIF-v1.7" }),
      () => parseAtifBundle({}),
      () => ingestAtif(encoder.encode("not json")),
      () => ingestAtif(Uint8Array.from([0x50, 0x4b, 1, 2, 3])),
    ];
    for (const refuse of refusals)
      expect(refuse).toThrowError(expect.objectContaining({ code: "INVALID_ATIF" }));
  });

  it("round-trips a Cua Bench-shaped run and its separate verifier result", () => {
    const imported = ingestAtif(cuaArchive());
    expect(imported.trajectory).toEqual(fixture());
    expect(imported.receipt).toMatchObject({ source: { kind: "external" }, partial: false });
    expect(imported.verifier).toEqual(result);
    const roundTrip = exportAtif(imported);
    const files = unzipSync(roundTrip);
    expect(Object.keys(files).sort()).toEqual([
      "imgs/card.png",
      "media-manifest.json",
      "receipt.json",
      "result.json",
      "trajectory.json",
    ]);
    expect(files["imgs/card.png"]).toEqual(png);
    expect(ingestAtif(roundTrip)).toEqual(imported);
  });

  it("reads standalone ATIF JSON and creates an external source receipt", () => {
    const trajectory = fixture();
    trajectory.steps.splice(1);
    expect(ingestAtif(json(trajectory))).toMatchObject({
      trajectory,
      receipt: { source: { kind: "external", id: "cua-document" }, partial: false },
      media: {},
    });
  });

  it("rejects an unsupported version, a skipped step ID and cross-step tool results", () => {
    expect(() => parseAtifTrajectory({ ...fixture(), schema_version: "ATIF-v1.7" })).toThrow(
      "ATIF-v1.8",
    );
    const trajectory = fixture();
    const step = required(trajectory.steps[1]);
    step.step_id = 3;
    expect(() => parseAtifTrajectory(trajectory)).toThrow("sequential");
    step.step_id = 2;
    const observation = required(step.observation);
    delete step.observation;
    trajectory.steps.push({ step_id: 3, source: "agent", message: "", observation });
    expect(() => parseAtifTrajectory(trajectory)).toThrow("same step");
  });

  it("rejects duplicate tool-call IDs and tools on human steps", () => {
    const trajectory = fixture();
    const step = required(trajectory.steps[1]);
    step.source = "user";
    expect(() => parseAtifTrajectory(trajectory)).toThrow("agent");
    step.source = "agent";
    required(step.tool_calls?.[1]).tool_call_id = "a";
    expect(() => parseAtifTrajectory(trajectory)).toThrow("Duplicate tool call");
  });

  it("rejects directory escape, external media, and attachments missing from the ZIP", () => {
    expect(() =>
      ingestAtif(zipSync({ "trajectory.json": json(fixture()), "../outside": png })),
    ).toThrow("relative");
    const trajectory = fixture();
    const content = required(trajectory.steps[1]?.observation?.results[1]?.content);
    if (typeof content !== "string" && content[0]?.type === "image") {
      content[0].source.path = "https://example.invalid/card.png";
    }
    expect(() => ingestAtif(cuaArchive(trajectory))).toThrow("relative");
    expect(() => ingestAtif(json(fixture()))).toThrow("missing");
  });

  it("rejects tampering with a declared attachment and ignores unrelated ZIP files", () => {
    const files = unzipSync(exportAtif(ingestAtif(cuaArchive())));
    files["imgs/card.png"] = png.map((byte, index) => (index === png.length - 1 ? byte ^ 1 : byte));
    expect(() => ingestAtif(zipSync(files))).toThrow("digest");
  });

  it("bounds both input bytes and the size of an inflated selected entry", () => {
    expect(() => ingestAtif(new Uint8Array(ATIF_MAX_INPUT_BYTES + 1))).toThrow("too large");
    expect(() =>
      ingestAtif(zipSync({ "trajectory.json": new Uint8Array(ATIF_MAX_INPUT_BYTES + 1) })),
    ).toThrow("too large");
  });

  it("omits reasoning and exact message copies while preserving distinct messages and the verifier", () => {
    const trajectory = fixture();
    const mirrored = required(trajectory.steps[1]);
    mirrored.reasoning_content = "private model reasoning";
    mirrored.message = mirrored.reasoning_content;
    trajectory.steps.push({
      step_id: 3,
      source: "agent",
      message: "Saved the contact. The phrase private model reasoning was entered in the notes.",
      reasoning_content: mirrored.reasoning_content,
    });
    const bundle = ingestAtif(cuaArchive(trajectory));
    const output = ingestAtif(exportAtif(bundle));
    expect(required(output.trajectory.steps[1]).reasoning_content).toBeUndefined();
    expect(required(output.trajectory.steps[1]).message).toBe("");
    expect(required(output.trajectory.steps[2]).reasoning_content).toBeUndefined();
    expect(required(output.trajectory.steps[2]).message).toBe(trajectory.steps[2]?.message);
    expect(output.verifier).toEqual(result);
    expect(output.receipt).toMatchObject({
      partial: true,
      omissions: [
        { kind: "reasoning_content", count: 2 },
        { kind: "mirrored_reasoning_message", count: 1 },
      ],
    });
    expect(required(bundle.trajectory.steps[1]).reasoning_content).toBe("private model reasoning");
    expect(required(bundle.trajectory.steps[1]).message).toBe("private model reasoning");
  });

  it("checks receipt lineage and unused in-memory attachments", () => {
    const bundle = ingestAtif(cuaArchive());
    expect(() =>
      parseAtifBundle({
        ...bundle,
        receipt: { ...bundle.receipt, steps: [{ stepId: 9, eventIds: ["event"] }] },
      }),
    ).toThrow("receipt");
    expect(() =>
      parseAtifBundle({ ...bundle, media: { ...bundle.media, "extra.png": "eA==" } }),
    ).toThrow("unreferenced");
  });
});
