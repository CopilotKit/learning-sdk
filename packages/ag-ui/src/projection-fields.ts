import { Buffer } from "node:buffer";

export type Fields = Record<string, unknown>;
export interface CallReference {
  name: string;
  owner: string;
}
export const object = (v: unknown): v is Fields =>
  v !== null && typeof v === "object" && !Array.isArray(v);
export const MAX_CHARS = 8192;
export const MAX_REFERENCES = 128;
// Match credential and media signatures used by the Learning evidence converter before these
// strings can enter a host outbox.
const privateValue =
  /(?:\b(?:password|passwd|api[-_ ]?key|authorization|set-cookie|cookie|(?:access|refresh)[-_ ]?token|client[-_ ]?secret)["']?\s*[:=]\s*["']?\S|\bBearer\s+\S+|\b(?:sk|cpk)[-_][A-Za-z0-9_-]{10,}|-----BEGIN [^-]*PRIVATE KEY-----|\beyJ[\w-]+\.eyJ[\w-]+\.[\w-]+|data:(?:video|audio|image)\/|data:[^,\s]*;base64,)/iu;
export const scrubText = (value: string) => (privateValue.test(value) ? "[redacted]" : value);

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

const privateName =
  /authorization|credential|password|passwd|secret|token|apikey|accesskey|privatekey|cookie|header|forwarded|vendorpayload|reasoning|thinking|chainofthought|systemprompt|developerprompt|screenshot|filebytes|encrypted|metadata|blob|base64|binary|image|audio|video|media|attachment|^prototype$|^constructor$|^proto$|^raw|^state$|^files?$/i;
const privateType =
  /^(?:input|output)?(?:image(?:url)?|audio|video|file|document|attachment|thinking|reasoning|encryptedreasoning)$/i;
// Nested copies of wire events lack the run and role checks of the observed stream.
const wireEventType =
  /^(?:(?:TEXT_MESSAGE|TOOL_CALL|STATE|ACTIVITY|RUN|STEP|SUBAGENT)_[A-Z_]+|REASONING(?:_[A-Z_]+)?|MESSAGES_SNAPSHOT|RAW|CUSTOM)$/u;
const mediaMimeType = /^(?:(?:audio|image|video)\/|application\/(?:pdf|octet-stream)\b)/i;
const credentialKey =
  /authorization|credential|password|passwd|secret|apikey|accesskey|token|privatekey|cookie/i;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Keep bounded JSON data. Omit values that consist entirely of excluded content. */
export function scrubJson(value: unknown): Json | undefined {
  let nodes = 0;
  let chars = 0;
  let exceeded = false;
  const visit = (input: unknown, depth: number): Json | undefined => {
    if (++nodes > 4096 || depth > 16 || chars > MAX_CHARS) {
      exceeded = true;
      return;
    }
    if (input === null || typeof input === "boolean") return input;
    if (typeof input === "number" && Number.isFinite(input)) return input;
    if (typeof input === "string") {
      chars += input.length;
      if (chars > MAX_CHARS) {
        exceeded = true;
        return;
      }
      const sanitized = scrubText(input);
      return sanitized === input ? sanitized : undefined;
    }
    if (Array.isArray(input)) {
      if (input.length > 4096 - nodes) {
        exceeded = true;
        return;
      }
      const items: Json[] = [];
      let hasValue = false;
      for (let i = 0; i < input.length && !exceeded; i++) {
        const descriptor = Object.getOwnPropertyDescriptor(input, i);
        const item = visit(descriptor?.value, depth + 1);
        hasValue ||= item !== undefined;
        items.push(item ?? null);
      }
      return input.length && !hasValue ? undefined : items;
    }
    if (!object(input)) return;
    const prototype = Object.getPrototypeOf(input);
    if (prototype !== null && prototype !== Object.prototype) return;
    const ownValue = (key: string): unknown => Object.getOwnPropertyDescriptor(input, key)?.value;
    const type = ownValue("type");
    const mimeType = ownValue("mimeType");
    if (
      typeof type === "string" &&
      type.length <= 48 &&
      (wireEventType.test(type) ||
        privateType.test(type.replace(/[^a-z0-9]/gi, "")) ||
        ((type === "data" || type === "url") &&
          typeof mimeType === "string" &&
          (type === "data" || mediaMimeType.test(mimeType))))
    )
      return;
    const role = ownValue("role");
    if (
      role === "reasoning" ||
      ((role === "system" || role === "developer") && Object.hasOwn(input, "content"))
    )
      return;
    const privateAttribute = [ownValue("key"), ownValue("name")].some(
      (attribute) =>
        typeof attribute === "string" &&
        (attribute.length > MAX_CHARS || credentialKey.test(attribute.replace(/[^a-z0-9]/gi, ""))),
    );
    const fields: Record<string, Json> = Object.create(null);
    let hasKeys = false;
    let hasValue = false;
    for (const key in input) {
      if (!Object.hasOwn(input, key)) continue;
      hasKeys = true;
      chars += key.length;
      if (++nodes > 4096 || chars > MAX_CHARS) {
        exceeded = true;
        break;
      }
      if (!reference(key) || privateName.test(key.replace(/[^a-z0-9]/gi, ""))) continue;
      if (privateAttribute && /(?:^key$|^name$|value$)/i.test(key)) continue;
      const item = visit(ownValue(key), depth + 1);
      if (exceeded) break;
      if (item !== undefined) {
        fields[key] = item;
        hasValue = true;
      }
    }
    return hasKeys && !hasValue ? undefined : fields;
  };
  const cleaned = visit(value, 0);
  return exceeded ? undefined : cleaned;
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

export function parseJson(source: string): unknown {
  try {
    return JSON.parse(source);
  } catch {
    return undefined;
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
