import { Buffer } from "node:buffer";

/** Only explicitly selected, top-level JSON scalars can leave a tool or product event. */
export type ProjectionScalar = string | boolean | number | null;

export interface RedactionContext {
  kind: "text" | "tool-argument" | "tool-result" | "custom";
  role?: "assistant" | "user";
  name?: string;
  field?: string;
}

export interface ProjectionPolicy {
  tools?: Readonly<Record<string, { arguments?: readonly string[]; result?: readonly string[] }>>;
  customEvents?: Readonly<Record<string, readonly string[]>>;
  /** Called on assembled text and each selected scalar. Returning undefined omits that value. */
  redact?: (value: ProjectionScalar, context: RedactionContext) => ProjectionScalar | undefined;
}

export type Fields = Record<string, unknown>;
export interface CallReference {
  name: string;
  owner: string;
}
export const object = (v: unknown): v is Fields =>
  v !== null && typeof v === "object" && !Array.isArray(v);
export const MAX_CHARS = 8192;
export const MAX_REFERENCES = 128;
const MAX_FIELDS = 32;
// Match credential and media signatures used by the Learning evidence converter before these
// strings can enter a host outbox or be exposed to a host redactor.
const privateValue =
  /(?:\b(?:password|passwd|api[-_ ]?key|authorization|set-cookie|cookie|(?:access|refresh)[-_ ]?token|client[-_ ]?secret)["']?\s*[:=]\s*["']?\S|\bBearer\s+\S+|\b(?:sk|cpk)[-_][A-Za-z0-9_-]{10,}|-----BEGIN [^-]*PRIVATE KEY-----|\beyJ[\w-]+\.eyJ[\w-]+\.[\w-]+|data:(?:video|audio|image)\/|data:[^,\s]*;base64,)/iu;
const scrub = (value: ProjectionScalar) =>
  typeof value === "string" && privateValue.test(value) ? "[redacted]" : value;

export function reference(v: unknown): string | undefined {
  if (
    typeof v !== "string" ||
    !v.length ||
    v.length > 512 ||
    /[\p{Cc}\p{Cs}]/u.test(v) ||
    privateValue.test(v)
  )
    return;
  return v;
}

export function lookup<T>(
  table: Readonly<Record<string, T>> | undefined,
  key: string,
): T | undefined {
  return table && Object.hasOwn(table, key) ? table[key] : undefined;
}

const privateName =
  /authorization|credential|password|passwd|secret|token|apikey|accesskey|privatekey|cookie|header|forwarded|raw|vendorpayload|reasoning|thinking|chainofthought|systemprompt|developerprompt|screenshot|filebytes|encrypted|metadata|blob|base64|binary|image|audio|video|media|attachment|prototype|constructor|^proto$|^raw$|^state$|^payload$|^files?$/i;
const scalar = (v: unknown): v is ProjectionScalar =>
  v === null ||
  typeof v === "boolean" ||
  (typeof v === "number" && Number.isFinite(v)) ||
  (typeof v === "string" && v.length <= MAX_CHARS);

export function selectScalar(
  value: unknown,
  context: RedactionContext,
  policy: ProjectionPolicy,
): ProjectionScalar | undefined {
  if (!scalar(value)) return;
  const safe = scrub(value);
  const selected = policy.redact ? policy.redact(safe, context) : safe;
  return scalar(selected) ? scrub(selected) : undefined;
}

export function selectFields(
  value: unknown,
  fields: readonly string[] | undefined,
  kind: RedactionContext["kind"],
  name: string,
  policy: ProjectionPolicy,
): Record<string, ProjectionScalar> | undefined {
  if (!fields?.length || !object(value)) return;
  const result: Record<string, ProjectionScalar> = Object.create(null);
  for (const field of fields.slice(0, MAX_FIELDS)) {
    if (
      !reference(field) ||
      privateName.test(field.replace(/[^a-z0-9]/gi, "")) ||
      !Object.hasOwn(value, field)
    )
      continue;
    const selected = selectScalar(value[field], { kind, name, field }, policy);
    if (selected !== undefined) result[field] = selected;
  }
  return Object.keys(result).length ? result : undefined;
}

/** Text parts can occur in accepted user and frontend tool messages. Never read media sources. */
export function visibleText(value: unknown): string | undefined {
  if (typeof value === "string") return value.length <= MAX_CHARS ? value : undefined;
  if (!Array.isArray(value) || value.length > MAX_REFERENCES) return;
  let text = "";
  for (const part of value) {
    if (!object(part) || part.type !== "text") continue;
    if (typeof part.text !== "string" || text.length + part.text.length > MAX_CHARS) return;
    text += part.text;
  }
  return text || undefined;
}

export function jsonObject(source: string | undefined): Fields | undefined {
  if (!source) return;
  try {
    const value: unknown = JSON.parse(source);
    if (object(value)) return value;
  } catch {
    // Partial, free-form and malformed JSON cannot be selected field by field.
  }
}

/** Leave room for lifecycle fields when observably valid IDs themselves fill the event. */
export function boundedReferences<T>(values: readonly T[], gap: (reason: string) => void): T[] {
  const refs: T[] = [];
  let bytes = 0;
  for (const value of values) {
    bytes += Buffer.byteLength(JSON.stringify(value)) + 1;
    if (bytes > 20 * 1024 || refs.length >= MAX_REFERENCES) {
      gap("Lifecycle references exceeded the capture limit.");
      break;
    }
    refs.push(value);
  }
  return refs;
}
export function runOutcome(value: unknown, gap: (reason: string) => void): Fields | undefined {
  if (!object(value)) return;
  if (value.type === "cancelled") return { type: "cancelled" };
  if (value.type === "success") {
    const pending = Array.isArray(value.pendingToolCallIds)
      ? boundedReferences(
          value.pendingToolCallIds
            .slice(0, MAX_REFERENCES + 1)
            .map(reference)
            .filter(Boolean),
          gap,
        )
      : undefined;
    return { type: "success", ...(pending && { pendingToolCallIds: pending }) };
  }
  if (value.type === "interrupt" && Array.isArray(value.interrupts)) {
    const interrupts: Fields[] = [];
    for (const item of value.interrupts.slice(0, MAX_REFERENCES + 1)) {
      if (!object(item)) continue;
      const id = reference(item.id);
      const toolCallId = reference(item.toolCallId);
      const subagentRunId = reference(item.subagentRunId);
      if (id)
        interrupts.push({
          id,
          ...(toolCallId && { toolCallId }),
          ...(subagentRunId && { subagentRunId }),
        });
    }
    return { type: "interrupt", interrupts: boundedReferences(interrupts, gap) };
  }
}
