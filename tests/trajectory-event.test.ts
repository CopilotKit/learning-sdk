import { describe, expect, it } from "vitest";
import { parseTrajectoryEvent } from "../src/capture/event";

const event = {
  type: "CUSTOM",
  name: "reservation.changed",
  timestamp: 1_700_000_000_000,
  value: { change: "seat" },
};

describe("parseTrajectoryEvent", () => {
  it("returns a JSON snapshot of a collector event", () => {
    const input = { ...event, value: { ...event.value } };
    const parsed = parseTrajectoryEvent(input);

    input.value.change = "meal";
    expect(parsed).toEqual(event);
  });

  it.each([
    null,
    { ...event, type: "TEXT_MESSAGE_CONTENT" },
    { ...event, name: "" },
    { ...event, name: "🧭".repeat(201) },
    { ...event, timestamp: Number.NaN },
    { ...event, timestamp: 253_402_300_800_000 },
    { ...event, value: undefined },
    { ...event, value: 1n },
  ])("rejects invalid capture input %#", (input) => {
    expect(() => parseTrajectoryEvent(input)).toThrowError(
      expect.objectContaining({ code: "INVALID_EVENT" }),
    );
  });
});
