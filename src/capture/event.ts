import { LearningError } from "../errors.js";

/** Validate a collector event and take a JSON snapshot of its payload. */
export function parseTrajectoryEvent(input: unknown): {
  type: "CUSTOM";
  name: string;
  timestamp: number;
  value: unknown;
} {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new LearningError("INVALID_EVENT", { detail: "Expected a trajectory event object." });
  }

  const { type, name, timestamp, value } = input as Record<string, unknown>;
  if (
    type !== "CUSTOM" ||
    typeof name !== "string" ||
    name.length === 0 ||
    name.length > 400 ||
    Array.from(name).length > 200 ||
    typeof timestamp !== "number" ||
    !Number.isFinite(timestamp) ||
    timestamp <= 0 ||
    timestamp >= 253_402_300_800_000
  ) {
    throw new LearningError("INVALID_EVENT", {
      detail: "Expected a CUSTOM event with a valid name and timestamp.",
    });
  }

  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    throw new LearningError("INVALID_EVENT", {
      detail: "The trajectory event value must be JSON-serializable.",
    });
  }
  if (json === undefined) {
    throw new LearningError("INVALID_EVENT", {
      detail: "The trajectory event value must be JSON-serializable.",
    });
  }

  return { type, name, timestamp, value: JSON.parse(json) as unknown };
}
