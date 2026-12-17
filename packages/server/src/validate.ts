import { LearningError, type Page } from "@learning-sdk/core";
import { invalidResponse, parsePage, record } from "@learning-sdk/core/internal";

export const invalidArgument = (detail: string) =>
  new LearningError("INVALID_ARGUMENT", { detail });

/** A required non-empty string. */
export const text = (value: unknown, name: string): string => {
  if (typeof value !== "string" || value.length === 0)
    throw invalidArgument(`${name} is required.`);
  return value;
};

/** A required non-empty string, encoded as one URL path segment. */
export const segment = (value: unknown, name: string) => {
  const id = text(value, name);
  if (id === "." || id === ".." || /[\ud800-\udfff]/u.test(id))
    throw invalidArgument(`${name} is not a valid path segment.`);
  return encodeURIComponent(id);
};

/** An RFC 3339 UTC time from a string or Date. */
export function timestamp(value: string | Date | undefined, name: string): string | undefined {
  if (value === undefined) return undefined;
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) throw invalidArgument(`${name} is not a valid time.`);
  return parsed.toISOString();
}

/** Checks the fields the SDK depends on. The rest follow the contract. */
export const object =
  <T>(...required: string[]) =>
  (data: unknown): T => {
    if (!record(data) || required.some((key) => !(key in data))) throw invalidResponse();
    return data as T;
  };

export const items =
  <T>(parse: (value: unknown) => T, key = "items") =>
  (data: unknown): Page<T> => {
    const page = parsePage<unknown>(data, key);
    return { items: page.items.map(parse), nextCursor: page.nextCursor };
  };
