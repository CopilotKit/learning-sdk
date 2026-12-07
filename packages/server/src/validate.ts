import { LearningError } from "@learning-sdk/core";

export const invalidArgument = (detail: string) =>
  new LearningError("INVALID_ARGUMENT", { detail });

/** A required non-empty string. */
export const text = (value: unknown, name: string): string => {
  if (typeof value !== "string" || value.length === 0)
    throw invalidArgument(`${name} is required.`);
  return value;
};

/** A required non-empty string, encoded as one URL path segment. */
export const segment = (value: unknown, name: string) => encodeURIComponent(text(value, name));

/** An RFC 3339 UTC time from a string or Date. */
export function timestamp(value: string | Date | undefined, name: string): string | undefined {
  if (value === undefined) return undefined;
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) throw invalidArgument(`${name} is not a valid time.`);
  return parsed.toISOString();
}
