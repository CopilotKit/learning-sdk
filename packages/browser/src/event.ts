import { LearningError } from "@learning-sdk/core";

export interface WireEvent {
  type: "CUSTOM";
  name: string;
  timestamp: number;
  value: Record<string, unknown> & { seq: number };
}

const invalid = (detail: string) => new LearningError("INVALID_ARGUMENT", { detail });
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Checks one logged event and takes a JSON snapshot of its value, so later changes by the app
 * cannot change what is sent. An object value keeps its fields; anything else is sent as
 * `{ data: value }`. The gateway orders and deduplicates by `seq`, so the key is reserved.
 */
export function toWireEvent(
  name: unknown,
  value: unknown,
  timestamp: number,
  seq: number,
): WireEvent {
  if (
    typeof name !== "string" ||
    name.length === 0 ||
    name.length > 400 ||
    Array.from(name).length > 200
  )
    throw invalid("The event name must be 1 to 200 characters.");
  let json: string | undefined;
  try {
    json = JSON.stringify(value === undefined ? {} : value);
  } catch {
    throw invalid("The event value must be JSON-serializable.");
  }
  if (json === undefined) throw invalid("The event value must be JSON-serializable.");
  const snapshot = JSON.parse(json) as unknown;
  if (isObject(snapshot) && Object.hasOwn(snapshot, "seq"))
    throw invalid("The key seq is reserved in an event value.");
  const fields = isObject(snapshot) ? snapshot : { data: snapshot };
  return { type: "CUSTOM", name, timestamp, value: { ...fields, seq } };
}
