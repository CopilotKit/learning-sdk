import {
  type CallReference,
  type Fields,
  MAX_REFERENCES,
  object,
  type ProjectionPolicy,
  reference,
  selectScalar,
  visibleText,
} from "./projection-fields.js";
import { type Write, writeResult } from "./projection-stream.js";

export function projectInput(
  input: readonly unknown[],
  requestedIds: readonly string[],
  policy: ProjectionPolicy,
  write: Write,
  gap: (reason: string) => void,
) {
  const historyIds = new Set<string>();
  const historyCalls = new Map<string, CallReference | undefined>();
  const inputIds: string[] = [];
  if (input.length > 4096) {
    gap("Message history exceeded the inspection limit; message and tool content was omitted.");
    return { completeHistory: false, historyIds, historyCalls, inputIds };
  }
  const requested = new Set(
    requestedIds
      .slice(0, MAX_REFERENCES)
      .map(reference)
      .filter((id): id is string => !!id),
  );
  if (requestedIds.length > MAX_REFERENCES) gap("Accepted message IDs exceeded the capture limit.");
  const messages = input;
  // Resolve only identity from assistant history. Never read historical arguments or text.
  let inspectedCalls = 0;
  for (const msg of messages) {
    if (!object(msg) || msg.role !== "assistant" || !Array.isArray(msg.toolCalls)) continue;
    inspectedCalls += msg.toolCalls.length;
    if (inspectedCalls > 4096) {
      gap("Tool history exceeded the inspection limit; message and tool content was omitted.");
      return { completeHistory: false, historyIds, historyCalls, inputIds };
    }
    const owner = reference(msg.subagentRunId) ?? "";
    for (const call of msg.toolCalls) {
      if (!object(call)) continue;
      const id = reference(call.id);
      if (!id) continue;
      const name =
        call.type === "function" && object(call.function)
          ? reference(call.function.name)
          : undefined;
      const known = historyCalls.get(id);
      if (
        !name ||
        (msg.subagentRunId !== undefined && !owner) ||
        (historyCalls.has(id) && (known?.name !== name || known.owner !== owner))
      ) {
        historyCalls.set(id, undefined);
      } else {
        historyCalls.set(id, { name, owner });
      }
    }
  }
  const selected = new Map<string, Fields | undefined>();
  for (const msg of messages) {
    if (!object(msg)) continue;
    const id = reference(msg.id);
    if (!id) continue;
    historyIds.add(id); // Output can echo prior messages without repeating their original roles.
    if (!requested.has(id)) continue;
    if (!selected.has(id)) {
      selected.set(id, msg);
      continue;
    }
    const previous = selected.get(id);
    if (!previous || previous === msg) continue;
    if (
      previous.role !== msg.role ||
      previous.toolCallId !== msg.toolCallId ||
      (typeof previous.error === "string") !== (typeof msg.error === "string") ||
      ((msg.role === "user" || msg.role === "tool") &&
        visibleText(previous.content) !== visibleText(msg.content))
    ) {
      selected.set(id, undefined);
      gap("Accepted message ID referred to conflicting messages.");
    }
  }
  for (const [id, msg] of selected) {
    requested.delete(id);
    if (!msg) continue;

    if (msg.role === "tool") {
      const call = reference(msg.toolCallId);
      if (call) {
        inputIds.push(id);
        const history = historyCalls.get(call);
        writeResult(
          write,
          policy,
          gap,
          id,
          call,
          history,
          msg.content,
          reference(msg.subagentRunId) ?? "",
          {
            errored: typeof msg.error === "string" && !!msg.error,
            fromHistory: true,
          },
        );
      } else gap("Accepted tool result lacked a stable call reference.");
    }
    if (msg.role !== "user") continue;
    const text = visibleText(msg.content);
    if (!text) {
      gap("Accepted user message had no bounded text.");
      continue;
    }
    try {
      const delta = selectScalar(text, { kind: "text", role: "user" }, policy);
      if (typeof delta !== "string" || !delta) continue;
      inputIds.push(id);
      write("TEXT_MESSAGE_START", id, { messageId: id, role: "user" });
      write("TEXT_MESSAGE_CONTENT", id, { messageId: id, role: "user", delta });
      write("TEXT_MESSAGE_END", id, { messageId: id });
    } catch {
      gap("Host redaction failed.");
    }
  }
  if (requested.size) gap("Accepted message reference was absent from bounded input history.");
  return { completeHistory: true, historyIds, historyCalls, inputIds };
}
