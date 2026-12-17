import type { PageOptions } from "@learning-sdk/core";
import { invalidResponse, refusal } from "@learning-sdk/core/internal";
import { account, type Context, write } from "./context.js";
import type { ConditionalWriteOptions, WriteOptions } from "./types.js";
import { invalidArgument, items, object, segment } from "./validate.js";
import { workflowPath } from "./workflows.js";

export interface RecordingPart {
  sha256: string;
  bytes: number;
  contentType: string;
}
export interface RecordingFrame extends RecordingPart {
  index: number;
  contentType: "image/jpeg" | "image/png";
  eventId?: string;
  atMs?: number;
}
export interface RecordingManifest {
  recordingId: string;
  workflowId?: string;
  frames: RecordingFrame[];
  narration?: RecordingPart & {
    contentType: "audio/mp4" | "audio/flac" | "audio/wav";
    durationMs: number;
    sampleRate: number;
  };
  events?: RecordingPart & { contentType: "application/octet-stream" };
  notes?: string;
}

export interface WorkflowRecording {
  workflowId: string;
  recordingId: string;
  interpretationId: string;
  graphFragmentId: string;
  createdBy: string;
  canWithdraw: boolean;
  createdAt: string;
  manifest: RecordingManifest;
  transcript: { passages: { startMs: number; endMs: number; text: string }[] } | null;
  graph: {
    states: { key: string; title: string; description: string; evidence: string[] }[];
    actions: {
      id: string;
      key: string;
      title: string;
      intent: string;
      from: string;
      to: string;
      evidence: string[];
      outcome: "observed" | "failed" | "unknown";
    }[];
    uncertainties: string[];
  };
}

const MiB = 1024 * 1024;
const recordingsPath = (root: string, id: string) => `${workflowPath(root, id)}/recordings`;
const path = (root: string, id: string, recordingId: string) =>
  `${recordingsPath(root, id)}/${segment(recordingId, "recordingId")}`;
const recording = object<WorkflowRecording>(
  "workflowId",
  "recordingId",
  "interpretationId",
  "manifest",
  "transcript",
  "graph",
  "canWithdraw",
);

export function recordingsResource(context: Context) {
  /** Bind each download to its manifest, including its declared type, exact length and digest. */
  async function download(
    at: WorkflowRecording,
    part: RecordingPart | undefined,
    suffix: string,
    cap: number,
    signal?: AbortSignal,
  ) {
    const root = await account(context).root();
    if (!part) throw invalidArgument("This part is absent from the recording manifest.");
    const { sha256, bytes, contentType } = part;
    const allowed =
      suffix === "narration"
        ? ["audio/mp4", "audio/flac", "audio/wav"]
        : suffix === "events"
          ? ["application/octet-stream"]
          : ["image/jpeg", "image/png"];
    if (!allowed.includes(contentType))
      throw invalidArgument("Invalid content type for this recording part.");
    if (
      !Number.isSafeInteger(bytes) ||
      bytes < 1 ||
      bytes > cap ||
      typeof sha256 !== "string" ||
      !/^[a-f0-9]{64}$/u.test(sha256) ||
      at.manifest.recordingId !== at.recordingId
    )
      throw invalidArgument("The recording manifest has invalid identifiers, size or digest.");
    const reply = await context.http.send({
      method: "GET",
      path: `${path(root, at.workflowId, at.recordingId)}/evidence/${suffix}`,
      expect: "bytes",
      mediaTypes: [contentType],
      responseHeaders: ["etag"],
      limit: bytes,
      signal,
    });
    if (!reply.ok) throw refusal(reply);
    const data = reply.data;
    if (
      !(data instanceof Uint8Array) ||
      data.length !== bytes ||
      reply.headers?.etag !== `"${sha256}"`
    )
      throw invalidResponse();
    if (!(data.buffer instanceof ArrayBuffer)) throw invalidResponse();
    const hash = await crypto.subtle.digest(
      "SHA-256",
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
    if (
      Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("") !== sha256
    )
      throw invalidResponse();
    return data;
  }
  return {
    list: (workflowId: string, options: PageOptions = {}) =>
      account(context).list<WorkflowRecording>(
        (root) => recordingsPath(root, workflowId),
        options,
        () => ({}),
        items(recording),
        8 * MiB,
      ),
    async get(workflowId: string, recordingId: string, options: { signal?: AbortSignal } = {}) {
      return account(context).get(
        (root) => path(root, workflowId, recordingId),
        {},
        options.signal,
        recording,
        8 * MiB,
      );
    },
    async downloadFrame(
      at: WorkflowRecording,
      index: number,
      options: { signal?: AbortSignal } = {},
    ) {
      if (!Number.isInteger(index) || index < 0 || index >= 18)
        throw invalidArgument("index must identify a frame in the manifest.");
      return download(
        at,
        at.manifest.frames.find((frame) => frame.index === index),
        `frames/${index}`,
        32 * MiB,
        options.signal,
      );
    },
    downloadNarration: (at: WorkflowRecording, options: { signal?: AbortSignal } = {}) =>
      download(at, at.manifest.narration, "narration", 32 * MiB, options.signal),
    downloadEvents: (at: WorkflowRecording, options: { signal?: AbortSignal } = {}) =>
      download(at, at.manifest.events, "events", MiB, options.signal),
    /** Permanently remove the lesson. Rebuilding dependent Skills is asynchronous. */
    withdraw: (workflowId: string, recordingId: string, options: WriteOptions) =>
      write(
        context,
        "DELETE",
        (root) => path(root, workflowId, recordingId),
        undefined,
        options,
        () => undefined,
      ),
  };
}

export interface ModelOperation {
  operationId: string;
  kind: "interpret" | "transcribe" | "draft" | "revise" | "graph_build" | "withdraw_lesson";
  state: "queued" | "running" | "succeeded" | "failed";
  step: string;
  progress: { done: number; total: number };
  result: Record<string, unknown> | null;
  error: { code: string; retryable: boolean } | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  version: number;
}

const operation = object<ModelOperation>(
  "operationId",
  "kind",
  "state",
  "step",
  "progress",
  "result",
  "error",
  "version",
);
export function operationsResource(context: Context) {
  return {
    list: (options: PageOptions & Partial<Pick<ModelOperation, "kind" | "state">> = {}) =>
      account(context).list<ModelOperation>(
        (root) => `${root}/learning/model-operations`,
        options,
        () => ({ kind: options.kind, state: options.state }),
        items(operation),
      ),
    async get(id: string, options: { signal?: AbortSignal } = {}) {
      return account(context).get(
        (root) => `${root}/learning/model-operations/${segment(id, "operationId")}`,
        {},
        options.signal,
        operation,
      );
    },
    /** Retry a failed generation against the reviewed Workflow version. */
    retryGeneration: (workflowId: string, options: ConditionalWriteOptions) =>
      write(
        context,
        "POST",
        (root) => `${workflowPath(root, workflowId)}/revisions`,
        { retryGeneration: true },
        options,
        operation,
      ),
  };
}
