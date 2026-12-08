import {
  boundedReferences,
  type CallReference,
  type Fields,
  jsonObject,
  lookup,
  MAX_CHARS,
  MAX_REFERENCES,
  object,
  type ProjectionPolicy,
  reference,
  selectFields,
  selectScalar,
  visibleText,
} from "./projection-fields.js";

export type Write = (type: string, entity: string, fields: Fields, part?: number) => void;
type Gap = (reason: string) => void;
type Message = {
  kind: "text";
  id: string;
  owner: string;
  visible: boolean;
  text: string;
  dropped: boolean;
};
type Call = { kind: "tool"; id: string; owner: string; name: string; args?: string };
type Entity = Message | Call;
const ownerFields = (owner: string) => (owner ? { subagentRunId: owner } : {});

export function writeResult(
  write: Write,
  policy: ProjectionPolicy,
  gap: Gap,
  messageId: string,
  toolCallId: string,
  call: CallReference | undefined,
  content: unknown,
  owner: string,
  options: { errored?: boolean; fromHistory?: boolean } = {},
) {
  const name = call?.name;
  const refs = {
    messageId,
    toolCallId,
    ...(name && { toolName: name }),
    ...(call?.owner && { toolCallSubagentRunId: call.owner }),
    ...ownerFields(owner),
  };
  const fields = name && lookup(policy.tools, name)?.result;
  if (name && fields) {
    const input = jsonObject(visibleText(content));
    let selected: ReturnType<typeof selectFields>;
    try {
      selected = selectFields(input, fields, "tool-result", name, policy);
    } catch {
      gap("Host redaction failed.");
    }
    if (selected) {
      // The Learning reader recognizes a leading "error" key, even when its value is null.
      const failed =
        options.errored ||
        (input && (Boolean(input.error) || input.ok === false || input.success === false));
      const { error, ...rest } = selected;
      const output = failed ? { error: error || true, ...rest } : rest;
      if (Object.keys(output).length) {
        if (options.fromHistory && call) {
          // The worker indexes tool names from STARTs in the current evidence window.
          // This names the earlier call for the result; it carries no args or new execution.
          write("TOOL_CALL_START", messageId, {
            name: "ag-ui.tool-reference",
            contextOnly: true,
            toolCallName: name,
            toolCallId,
            messageId,
            ...ownerFields(call.owner),
          });
        }
        write("TOOL_CALL_RESULT", messageId, {
          ...refs,
          role: "tool",
          content: JSON.stringify(output),
        });
        return;
      }
    }
  }
  write("CUSTOM", messageId, { ...refs, name: "ag-ui.tool-result-omitted", value: { ...refs } });
}

export function createRunStream(
  write: Write,
  policy: ProjectionPolicy,
  gap: Gap,
  historyIds: ReadonlySet<string>,
  historyCalls: ReadonlyMap<string, CallReference | undefined>,
) {
  // Retain IDs/names across a call end until its result, never the completed argument buffer.
  const messages = new Map<string, Message>();
  const calls = new Map<string, Call>();
  const callRefs = new Map<string, CallReference | undefined>();
  const pending = new Set<string>();
  const lanes = new Map<string, Entity>();
  const agents = new Map<string, "active" | "closed">();
  const results = new Set<string>();
  const messageOwners = new Map<string, string>();
  let customIndex = 0;
  let omitted = 0;
  const omit = () => {
    omitted = Math.min(omitted + 1, Number.MAX_SAFE_INTEGER);
  };

  // An explicit message may span interleaved tool, custom, or subagent events. Redact
  // the complete bounded message on close so no fragment bypasses a redaction rule.
  function flushText(message: Message) {
    if (message.visible && message.text && !message.dropped) {
      try {
        const delta = selectScalar(message.text, { kind: "text", role: "assistant" }, policy);
        if (typeof delta === "string" && delta) {
          write("TEXT_MESSAGE_CONTENT", message.id, {
            messageId: message.id,
            role: "assistant",
            delta,
            ...ownerFields(message.owner),
          });
        }
      } catch {
        gap("Host redaction failed.");
      }
    }
    message.text = "";
  }

  function close(entity: Entity, incomplete: boolean) {
    const flags = { ...ownerFields(entity.owner), ...(incomplete && { incomplete: true }) };
    if (entity.kind === "text") {
      flushText(entity);
      if (entity.visible) write("TEXT_MESSAGE_END", entity.id, { messageId: entity.id, ...flags });
      messages.delete(entity.id);
    } else {
      const refs = { toolCallId: entity.id, toolName: entity.name, ...flags };
      if (entity.args) {
        const value = jsonObject(entity.args);
        try {
          const args = selectFields(
            value,
            lookup(policy.tools, entity.name)?.arguments,
            "tool-argument",
            entity.name,
            policy,
          );
          if (args) write("TOOL_CALL_ARGS", entity.id, { ...refs, delta: JSON.stringify(args) });
          if (!value) gap("Tool arguments were incomplete or malformed.");
        } catch {
          gap("Host redaction failed.");
        }
      }
      write("TOOL_CALL_END", entity.id, refs);
      calls.delete(entity.id);
    }
    if (lanes.get(entity.owner) === entity) lanes.delete(entity.owner);
  }

  function appendText(message: Message, delta: unknown) {
    if (!message.visible || message.dropped || typeof delta !== "string" || !delta.length) return;
    if (message.text.length + delta.length <= MAX_CHARS) {
      message.text += delta;
      return;
    }
    // Credentials and host redaction rules may span fragments. Never split an unchecked
    // span at the limit and resume capturing a credential's tail.
    message.dropped = true;
    message.text = "";
    gap("Message text exceeded the capture limit.");
  }

  function appendArgs(call: Call, delta: unknown) {
    if (call.args === undefined || typeof delta !== "string") return;
    if (call.args.length + delta.length > MAX_CHARS) {
      call.args = undefined;
      gap("Tool arguments exceeded the capture limit.");
    } else {
      call.args += delta;
    }
  }

  function openText(id: string, role: unknown, owner: string): Message | undefined {
    if (messageOwners.has(id) || messageOwners.size >= MAX_REFERENCES) {
      const previous = messages.get(id);
      if (previous) {
        previous.visible = false;
        previous.text = "";
      }
      gap("Message reference was ambiguous or exceeded the capture limit.");
      return;
    }
    messageOwners.set(id, owner);
    const visible = (role === "assistant" || role === undefined) && !historyIds.has(id);
    const message: Message = {
      kind: "text",
      id,
      owner,
      visible,
      text: "",
      dropped: false,
    };
    messages.set(id, message);
    if (visible)
      write("TEXT_MESSAGE_START", id, { messageId: id, role: "assistant", ...ownerFields(owner) });
    return message;
  }

  function openCall(id: string, value: Fields, owner: string): Call | undefined {
    const name = reference(value.toolCallName);
    if (historyCalls.has(id)) {
      const original = historyCalls.get(id);
      if (
        !original ||
        original.name !== name ||
        (value.subagentRunId !== undefined && original.owner !== owner)
      ) {
        callRefs.set(id, undefined);
        gap("Tool reference conflicted with prior input history.");
      }
      return;
    }
    if (!name || callRefs.has(id) || callRefs.size >= MAX_REFERENCES) {
      if (callRefs.has(id)) {
        callRefs.set(id, undefined);
        const previous = calls.get(id);
        if (previous) previous.args = undefined;
      }
      gap("Tool reference was ambiguous or exceeded the capture limit.");
      return;
    }
    callRefs.set(id, { name, owner });
    pending.add(id);
    const call: Call = {
      kind: "tool",
      id,
      name,
      owner,
      args: lookup(policy.tools, name)?.arguments?.length ? "" : undefined,
    };
    calls.set(id, call);
    const parentMessageId = reference(value.parentMessageId);
    write("TOOL_CALL_START", id, {
      toolCallId: id,
      toolCallName: name,
      ...(parentMessageId && { parentMessageId }),
      ...ownerFields(owner),
    });
    return call;
  }

  function chunk(value: Fields, owner: string, kind: "text" | "tool") {
    const rawId = kind === "text" ? value.messageId : value.toolCallId;
    const id = reference(rawId);
    if (rawId !== undefined && !id) {
      omit();
      return;
    }
    let lane = lanes.get(owner);
    if (lane && (lane.kind !== kind || (id && lane.id !== id))) {
      close(lane, false);
      lane = undefined;
    }
    if (!lane) {
      if (!id) {
        gap("Chunk continuation had no attributable opener.");
        return;
      }
      lane = kind === "text" ? openText(id, value.role, owner) : openCall(id, value, owner);
      if (!lane) return;
      lanes.set(owner, lane);
    }
    if (lane.kind === "text") {
      if (value.role !== undefined && value.role !== "assistant") lane.visible = false;
      appendText(lane, value.delta);
    } else {
      appendArgs(lane, value.delta);
    }
  }

  function handle(value: Fields) {
    const type = value.type;
    const isText =
      type === "TEXT_MESSAGE_CHUNK" ||
      type === "TEXT_MESSAGE_CONTENT" ||
      type === "TEXT_MESSAGE_END";
    const isTool =
      type === "TOOL_CALL_CHUNK" || type === "TOOL_CALL_ARGS" || type === "TOOL_CALL_END";
    const messageId = reference(value.messageId);
    const toolCallId = reference(value.toolCallId);
    let owner = reference(value.subagentRunId) ?? "";
    if (value.subagentRunId !== undefined && !owner) {
      omit();
      return;
    }
    if (type === "SUBAGENT_STARTED") {
      const parent = reference(value.parentSubagentRunId);
      if (
        !owner ||
        agents.size >= MAX_REFERENCES ||
        agents.has(owner) ||
        (value.parentSubagentRunId !== undefined && (!parent || !agents.has(parent)))
      ) {
        omit();
        return;
      }
      agents.set(owner, "active");
      const parentToolCallId = reference(value.parentToolCallId);
      const parentMessageId = reference(value.parentMessageId);
      write(type, owner, {
        subagentRunId: owner,
        ...(parent && { parentSubagentRunId: parent }),
        ...(parentToolCallId && { parentToolCallId }),
        ...(parentMessageId && { parentMessageId }),
      });
      return;
    }
    // A continuation can identify the open subagent lane by entity ID alone.
    if (!owner && isText && messageId) owner = messages.get(messageId)?.owner ?? "";
    if (!owner && isTool && toolCallId) owner = calls.get(toolCallId)?.owner ?? "";
    if (
      !owner &&
      value.subagentRunId === undefined &&
      !messageId &&
      !toolCallId &&
      (type === "TEXT_MESSAGE_CHUNK" || type === "TOOL_CALL_CHUNK")
    ) {
      const kind = type === "TEXT_MESSAGE_CHUNK" ? "text" : "tool";
      if (lanes.get("")?.kind !== kind) {
        const matching = [...lanes.values()].filter((entity) => entity.kind === kind);
        if (matching.length > 1) {
          gap("Chunk continuation had ambiguous subagent attribution.");
          return;
        }
        owner = matching[0]?.owner ?? "";
      }
    }
    // AG-UI attribution is valid without lifecycle events and after a subagent closes.
    // A call inherits its parent message's owner when its own attribution is absent.
    if (
      (type === "TOOL_CALL_START" || type === "TOOL_CALL_CHUNK") &&
      typeof value.parentMessageId === "string"
    ) {
      const parentOwner = messageOwners.get(value.parentMessageId);
      if (parentOwner !== undefined) {
        if (value.subagentRunId !== undefined && owner !== parentOwner) {
          omit();
          return;
        }
        owner = parentOwner;
      }
    }
    const lane = lanes.get(owner);
    if (type === "TEXT_MESSAGE_CHUNK" || type === "TOOL_CALL_CHUNK") {
      chunk(value, owner, type === "TEXT_MESSAGE_CHUNK" ? "text" : "tool");
      return;
    }
    if (lane) close(lane, false);
    switch (type) {
      case "TEXT_MESSAGE_START":
        if (messageId) openText(messageId, value.role, owner);
        break;
      case "TEXT_MESSAGE_CONTENT":
      case "TEXT_MESSAGE_END": {
        const msg = messageId && messages.get(messageId);
        if (!msg || msg.owner !== owner) {
          omit();
          break;
        }
        if (type === "TEXT_MESSAGE_END") close(msg, false);
        else appendText(msg, value.delta);
        break;
      }
      case "TOOL_CALL_START":
        if (toolCallId) openCall(toolCallId, value, owner);
        break;
      case "TOOL_CALL_ARGS":
      case "TOOL_CALL_END": {
        const call = toolCallId && calls.get(toolCallId);
        if (!call || call.owner !== owner) {
          omit();
          break;
        }
        if (type === "TOOL_CALL_END") close(call, false);
        else appendArgs(call, value.delta);
        break;
      }
      case "TOOL_CALL_RESULT":
        if (!messageId || !toolCallId || historyIds.has(messageId) || results.has(messageId)) break;
        if (results.size >= MAX_REFERENCES) {
          gap("Tool results exceeded the capture limit.");
          break;
        }
        results.add(messageId);
        pending.delete(toolCallId);
        writeResult(
          write,
          policy,
          gap,
          messageId,
          toolCallId,
          callRefs.has(toolCallId) ? callRefs.get(toolCallId) : historyCalls.get(toolCallId),
          value.content,
          owner,
          { fromHistory: !callRefs.has(toolCallId) },
        );
        break;
      case "CUSTOM": {
        const name = reference(value.name);
        if (
          !name ||
          name === "thread.message" ||
          name === "learning.evidence_gap" ||
          name.startsWith("ag-ui.") ||
          !lookup(policy.customEvents, name)
        ) {
          omit();
          break;
        }
        try {
          const selected = selectFields(
            value.value,
            lookup(policy.customEvents, name),
            "custom",
            name,
            policy,
          );
          if (selected)
            write(type, name, { name, value: selected, ...ownerFields(owner) }, customIndex++);
          else omit();
        } catch {
          gap("Host redaction failed.");
        }
        break;
      }
      case "SUBAGENT_FINISHED":
      case "SUBAGENT_ERROR": {
        if (!owner || agents.get(owner) !== "active") {
          omit();
          break;
        }
        for (const entity of [...messages.values(), ...calls.values()])
          if (entity.owner === owner) close(entity, true);
        agents.set(owner, "closed");
        const outcome =
          object(value.outcome) && ["success", "suspended"].includes(String(value.outcome.type))
            ? { type: value.outcome.type }
            : undefined;
        write(type, owner, { subagentRunId: owner, ...(outcome && { outcome }) });
        break;
      }
      default:
        omit();
    }
  }

  return {
    handle,
    pending() {
      return pending.size ? { pendingToolCallIds: boundedReferences([...pending], gap) } : {};
    },
    modelBoundary() {
      for (const lane of lanes.values()) close(lane, false);
    },
    close(incomplete: boolean) {
      for (const lane of lanes.values()) close(lane, incomplete);
      for (const message of messages.values()) close(message, true);
      for (const call of calls.values()) close(call, true);
      if (omitted) gap(`Unsupported or unattributed observations omitted: ${omitted}.`);
    },
  };
}
