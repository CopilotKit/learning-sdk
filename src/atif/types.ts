// Plain TypeScript types for the ATIF v1.8 exchange. They do not mention the validator that
// checks them, so the public API does not depend on a validation library's major version.

export type AtifImageMediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";
export type AtifAudioMediaType =
  | "audio/wav"
  | "audio/mpeg"
  | "audio/mp4"
  | "audio/aac"
  | "audio/ogg"
  | "audio/flac"
  | "audio/webm"
  | "audio/aiff";
export type AtifMediaType = AtifImageMediaType | AtifAudioMediaType;

export type AtifContentPart =
  | { type: "text"; text: string; source?: null | undefined }
  | {
      type: "image";
      text?: null | undefined;
      source: { path: string; media_type: AtifImageMediaType };
    }
  | {
      type: "audio";
      text?: null | undefined;
      source: {
        path: string;
        media_type: AtifAudioMediaType;
        duration_sec?: number | null | undefined;
      };
    };

type Extra = Record<string, unknown>;
type Maybe<T> = T | null | undefined;
type Message = string | AtifContentPart[];

export interface AtifToolCall {
  tool_call_id: string;
  function_name: string;
  arguments: Extra;
  extra?: Maybe<Extra>;
}

export interface AtifSubagentRef {
  trajectory_id?: Maybe<string>;
  session_id?: Maybe<string>;
  trajectory_path?: Maybe<string>;
  extra?: Maybe<Extra>;
}

export interface AtifObservationResult {
  source_call_id?: Maybe<string>;
  content?: Maybe<Message>;
  subagent_trajectory_ref?: Maybe<AtifSubagentRef[]>;
  extra?: Maybe<Extra>;
}

export interface AtifMetrics {
  prompt_tokens?: Maybe<number>;
  completion_tokens?: Maybe<number>;
  cached_tokens?: Maybe<number>;
  cost_usd?: Maybe<number>;
  prompt_token_ids?: Maybe<number[]>;
  completion_token_ids?: Maybe<number[]>;
  logprobs?: Maybe<number[]>;
  extra?: Maybe<Extra>;
}

export interface AtifStep {
  step_id: number;
  source: "agent" | "user" | "system";
  timestamp?: Maybe<string>;
  message: Message;
  model_name?: Maybe<string>;
  reasoning_effort?: Maybe<string | number>;
  reasoning_content?: Maybe<string>;
  tool_calls?: Maybe<AtifToolCall[]>;
  observation?: Maybe<{ results: AtifObservationResult[] }>;
  metrics?: Maybe<AtifMetrics>;
  is_copied_context?: Maybe<boolean>;
  llm_call_count?: Maybe<number>;
  extra?: Maybe<Extra>;
}

export interface AtifTrajectory {
  schema_version: "ATIF-v1.8";
  agent: {
    name: string;
    version: string;
    model_name?: Maybe<string>;
    tool_definitions?: Maybe<Extra[]>;
    extra?: Maybe<Extra>;
  };
  steps: AtifStep[];
  session_id?: Maybe<string>;
  trajectory_id?: Maybe<string>;
  continued_trajectory_ref?: Maybe<string>;
  notes?: Maybe<string>;
  final_metrics?: Maybe<{
    total_prompt_tokens?: Maybe<number>;
    total_completion_tokens?: Maybe<number>;
    total_cached_tokens?: Maybe<number>;
    total_cost_usd?: Maybe<number>;
    total_steps?: Maybe<number>;
    extra?: Maybe<Extra>;
  }>;
  extra?: Maybe<Extra>;
  subagent_trajectories?: Maybe<AtifTrajectory[]>;
}

export interface AtifReceipt {
  source: {
    kind: "learning" | "external";
    id?: string | undefined;
    digest?: string | undefined;
    runId?: string | undefined;
  };
  partial: boolean;
  gaps: string[];
  steps: { stepId: number; eventIds: string[] }[];
  omissions: { kind: string; count: number }[];
  evidence?:
    | {
        eventId: string;
        kind: string;
        timestamp?: string | undefined;
        position?: string | undefined;
        actor?: string | undefined;
      }[]
    | undefined;
}

/** The in-memory ATIF exchange form: a document, its receipt and base64 attachments by path. */
export interface AtifBundle {
  trajectory: AtifTrajectory;
  receipt: AtifReceipt;
  /** Base64 attachment bytes, keyed by the path the document references. */
  media: Record<string, string>;
  verifier?: unknown;
}
