import { LearningError } from "@learning-sdk/core";
import { z } from "zod";
import type { AtifBundle, AtifReceipt, AtifTrajectory } from "./types.js";

export const invalidAtif = (detail: string) => new LearningError("INVALID_ATIF", { detail });

export const ATIF_MAX_INPUT_BYTES = 25 * 1024 * 1024;
export const ATIF_MAX_MEDIA = 128;
const maxItems = 10_000;
const maxMessageLength = 1024 * 1024;
const maxBase64Length = Math.ceil(ATIF_MAX_INPUT_BYTES / 3) * 4;
const identifier = z.string().min(1).max(1024);
const timestamp = z.iso.datetime({ offset: true });
const text = z.string().max(maxMessageLength);
const count = z.int().nonnegative();
const stepId = z.int().min(1).max(maxItems);
const extra = z.record(z.string(), z.unknown());

export const ImageMediaType = z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]);
export const AudioMediaType = z.enum([
  "audio/wav",
  "audio/mpeg",
  "audio/mp4",
  "audio/aac",
  "audio/ogg",
  "audio/flac",
  "audio/webm",
  "audio/aiff",
]);
const audioAliases: Readonly<Record<string, string>> = {
  "audio/mp3": "audio/mpeg",
  "audio/mpga": "audio/mpeg",
  "audio/x-mpeg": "audio/mpeg",
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/vnd.wave": "audio/wav",
  "audio/x-m4a": "audio/mp4",
  "audio/m4a": "audio/mp4",
  "audio/x-aac": "audio/aac",
  "audio/x-flac": "audio/flac",
  "audio/x-aiff": "audio/aiff",
};

const standardFiles = new Set([
  "trajectory.json",
  "receipt.json",
  "result.json",
  "media-manifest.json",
]);
export const pathKey = (path: string) => path.normalize("NFC").toLowerCase();

export function relativePath(path: string) {
  if (
    !path ||
    path.length > 512 ||
    /[:\\<>"|?*\p{Cc}]/u.test(path) ||
    path
      .split("/")
      .some(
        (part) =>
          !part ||
          /[. ]$/u.test(part) ||
          part === "__proto__" ||
          part === "constructor" ||
          part === "prototype",
      )
  ) {
    return false;
  }
  return true;
}

export const MediaPath = z
  .string()
  .refine(
    (path) => relativePath(path) && !standardFiles.has(pathKey(path)),
    "Use a relative media path inside the ATIF bundle.",
  );

const TextPart = z.strictObject({ type: z.literal("text"), text, source: z.null().optional() });
const ImagePart = z.strictObject({
  type: z.literal("image"),
  text: z.null().optional(),
  source: z.strictObject({ path: MediaPath, media_type: ImageMediaType }),
});
const AudioPart = z.strictObject({
  type: z.literal("audio"),
  text: z.null().optional(),
  source: z.strictObject({
    path: MediaPath,
    media_type: z.preprocess((value) => {
      if (typeof value !== "string") return value;
      const spelling = value.trim().toLowerCase();
      return audioAliases[spelling] ?? spelling;
    }, AudioMediaType),
    duration_sec: z.number().nonnegative().nullish(),
  }),
});

const ContentPart = z.discriminatedUnion("type", [TextPart, ImagePart, AudioPart]);
type InferredContentPart = z.infer<typeof ContentPart>;

const message = z.union([text, z.array(ContentPart).max(maxItems)]);
const ToolCall = z.strictObject({
  tool_call_id: identifier,
  function_name: identifier,
  arguments: extra,
  extra: extra.nullish(),
});
const SubagentRef = z
  .strictObject({
    trajectory_id: identifier.nullish(),
    session_id: identifier.nullish(),
    trajectory_path: identifier.nullish(),
    extra: extra.nullish(),
  })
  .refine(
    (ref) => Boolean(ref.trajectory_id || ref.trajectory_path),
    "An ATIF subagent reference requires a document ID or path.",
  );
const ObservationResult = z.strictObject({
  source_call_id: identifier.nullish(),
  content: message.nullish(),
  subagent_trajectory_ref: z.array(SubagentRef).max(maxItems).nullish(),
  extra: extra.nullish(),
});
const Observation = z.strictObject({ results: z.array(ObservationResult).max(maxItems) });
const Metrics = z.strictObject({
  prompt_tokens: count.nullish(),
  completion_tokens: count.nullish(),
  cached_tokens: count.nullish(),
  cost_usd: z.number().nullish(),
  prompt_token_ids: z.array(count).max(maxItems).nullish(),
  completion_token_ids: z.array(count).max(maxItems).nullish(),
  logprobs: z.array(z.number()).max(maxItems).nullish(),
  extra: extra.nullish(),
});
const Step = z.strictObject({
  step_id: stepId,
  source: z.enum(["agent", "user", "system"]),
  timestamp: timestamp.nullish(),
  message,
  model_name: identifier.nullish(),
  reasoning_effort: z.union([identifier, z.number()]).nullish(),
  reasoning_content: text.nullish(),
  tool_calls: z.array(ToolCall).max(maxItems).nullish(),
  observation: Observation.nullish(),
  metrics: Metrics.nullish(),
  is_copied_context: z.boolean().nullish(),
  llm_call_count: count.nullish(),
  extra: extra.nullish(),
});
type InferredStep = z.infer<typeof Step>;

const Agent = z.strictObject({
  name: identifier,
  version: identifier,
  model_name: identifier.nullish(),
  tool_definitions: z.array(extra).max(maxItems).nullish(),
  extra: extra.nullish(),
});
const FinalMetrics = z.strictObject({
  total_prompt_tokens: count.nullish(),
  total_completion_tokens: count.nullish(),
  total_cached_tokens: count.nullish(),
  total_cost_usd: z.number().nullish(),
  total_steps: count.nullish(),
  extra: extra.nullish(),
});
const TrajectoryFields = z.strictObject({
  schema_version: z.literal("ATIF-v1.8"),
  agent: Agent,
  steps: z.array(Step).min(1).max(maxItems),
  session_id: identifier.nullish(),
  trajectory_id: identifier.nullish(),
  continued_trajectory_ref: identifier.nullish(),
  notes: text.nullish(),
  final_metrics: FinalMetrics.nullish(),
  extra: extra.nullish(),
});
type InferredTrajectory = z.infer<typeof TrajectoryFields> & {
  subagent_trajectories?: InferredTrajectory[] | null | undefined;
};

function trajectorySchema(depth: number): z.ZodType<InferredTrajectory> {
  // A finite schema gives both the runtime validator and OpenAPI a bounded shape.
  const nested =
    depth === 0 ? z.array(z.never()).max(0) : z.array(trajectorySchema(depth - 1)).max(32);
  return TrajectoryFields.extend({ subagent_trajectories: nested.nullish() }).superRefine(
    (trajectory, context) => {
      const issue = (message: string, path: (string | number)[]) =>
        context.addIssue({ code: "custom", message, path });
      const calls = new Set<string>();
      const subagentIds = new Set<string>();
      for (const [index, subagent] of (trajectory.subagent_trajectories ?? []).entries()) {
        const id = subagent.trajectory_id;
        if (!id || subagentIds.has(id)) {
          issue("Embedded ATIF subagents require unique document IDs.", [
            "subagent_trajectories",
            index,
            "trajectory_id",
          ]);
        } else {
          subagentIds.add(id);
        }
      }
      for (const [index, step] of trajectory.steps.entries()) {
        const at = ["steps", index];
        if (step.step_id !== index + 1) {
          issue("ATIF step IDs must be sequential from 1.", [...at, "step_id"]);
        }
        if (
          step.source !== "agent" &&
          [
            step.model_name,
            step.reasoning_effort,
            step.reasoning_content,
            step.tool_calls,
            step.metrics,
          ].some((entry) => entry != null)
        ) {
          issue("Only agent steps can contain tool calls, model details or reasoning.", at);
        }
        if (
          step.source === "agent" &&
          step.llm_call_count === 0 &&
          (step.reasoning_content != null || step.metrics != null)
        ) {
          issue("A deterministic agent step cannot have model reasoning or metrics.", at);
        }
        const stepCalls = new Set<string>();
        for (const [position, call] of (step.tool_calls ?? []).entries()) {
          if (calls.has(call.tool_call_id)) {
            issue("Duplicate tool call ID in the ATIF trajectory.", [
              ...at,
              "tool_calls",
              position,
            ]);
          }
          calls.add(call.tool_call_id);
          stepCalls.add(call.tool_call_id);
        }
        for (const [position, result] of (step.observation?.results ?? []).entries()) {
          if (result.source_call_id != null && !stepCalls.has(result.source_call_id)) {
            issue("An ATIF tool result must link to a call on the same step.", [
              ...at,
              "observation",
              "results",
              position,
              "source_call_id",
            ]);
          }
          for (const ref of result.subagent_trajectory_ref ?? []) {
            if (!ref.trajectory_path && ref.trajectory_id && !subagentIds.has(ref.trajectory_id)) {
              issue("The ATIF subagent document ID is unresolved.", [
                ...at,
                "observation",
                "results",
                position,
              ]);
            }
          }
        }
      }
    },
  );
}

export const AtifTrajectorySchema = trajectorySchema(2);

export const AtifReceiptSchema = z.strictObject({
  source: z.strictObject({
    kind: z.enum(["learning", "external"]),
    id: identifier.optional(),
    digest: identifier.optional(),
    runId: identifier.optional(),
  }),
  partial: z.boolean(),
  gaps: z.array(identifier).max(maxItems),
  steps: z
    .array(
      z.strictObject({
        stepId,
        eventIds: z.array(identifier).min(1).max(maxItems),
      }),
    )
    .max(maxItems),
  omissions: z.array(z.strictObject({ kind: identifier, count: count.min(1) })).max(maxItems),
  evidence: z
    .array(
      z.strictObject({
        eventId: identifier,
        kind: identifier,
        timestamp: timestamp.optional(),
        position: identifier.optional(),
        actor: identifier.optional(),
      }),
    )
    .max(maxItems)
    .optional(),
});
type InferredReceipt = z.infer<typeof AtifReceiptSchema>;

export const AtifBundleSchema = z
  .strictObject({
    trajectory: AtifTrajectorySchema,
    receipt: AtifReceiptSchema,
    media: z.record(MediaPath, z.string().min(4).max(maxBase64Length)),
    verifier: z.unknown().optional(),
  })
  .superRefine(({ trajectory, receipt }, context) => {
    const mapped = new Set<number>();
    for (const [index, { stepId: id }] of receipt.steps.entries()) {
      if (mapped.has(id) || id > trajectory.steps.length) {
        context.addIssue({
          code: "custom",
          message: "The ATIF receipt must map each existing step at most once.",
          path: ["receipt", "steps", index],
        });
      }
      mapped.add(id);
    }
  });
type InferredBundle = z.infer<typeof AtifBundleSchema>;

// The public types are written out in types.ts. These checks fail the build if the validator and
// the published types ever disagree.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
export const typesMatchValidator: [
  Same<InferredContentPart, import("./types.js").AtifContentPart>,
  Same<InferredStep, import("./types.js").AtifStep>,
  Same<InferredTrajectory, AtifTrajectory>,
  Same<InferredReceipt, AtifReceipt>,
  Same<InferredBundle, AtifBundle>,
] = [true, true, true, true, true];
