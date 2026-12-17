import type { Page, PageOptions } from "@learning-sdk/core";
import { invalidResponse, pageRequest, record, refusal } from "@learning-sdk/core/internal";
import { account, type Context, write } from "./context.js";
import type {
  ConditionalWriteOptions,
  SkillCheckpoint,
  SkillDraft,
  WriteOptions,
} from "./types.js";
import { invalidArgument, items, object, segment } from "./validate.js";
import { workflowPath } from "./workflows.js";

export interface DraftMarker {
  workflowId: string;
  version: number;
  durableSeq: number;
}

export interface DraftSnapshot extends DraftMarker {
  /** Null when the version and durable sequence matched a supplied marker. */
  files: Record<string, string> | null;
}

export interface SkillChange {
  changeId: string;
  actorId: string;
  actorName: string | null;
  baseVersion: number;
  resultVersion: number;
  baseSeq: number;
  resultSeq: number;
  kind: "human" | "workflow" | "recording" | "trajectory" | "withdrawal" | "undo" | "restore";
  causeId: string;
  reason: string;
  affectsAuthoredContent: boolean;
  revertsId: string | null;
  createdAt: string;
}

export interface SkillChangeDetail extends SkillChange {
  before: Record<string, string>;
  after: Record<string, string>;
  evidence: {
    workflowId?: string;
    causeId?: string;
    recordingId?: string;
    revisionId?: string;
    insightId?: string;
    lineageId?: string;
    eventIds?: string[];
    spans?: { startMs: number; endMs: number }[];
  }[];
}

export type SkillEditReceipt = Omit<SkillDraft, "files">;

const receipt = object<SkillEditReceipt>("workflowId", "version", "filesDigest");
const draft = object<SkillDraft>("workflowId", "version", "filesDigest", "files");
const path =
  (id: string, suffix = "") =>
  (root: string) =>
    `${workflowPath(root, id)}/skill${suffix}`;
const fileLimit = 16 * 1024 * 1024;

function validateFiles(data: unknown, id: string) {
  const skill = draft(data);
  if (
    skill.workflowId !== id ||
    !Number.isSafeInteger(skill.version) ||
    skill.version < 0 ||
    !(
      skill.filesDigest === null ||
      (typeof skill.filesDigest === "string" && /^[a-f0-9]{64}$/u.test(skill.filesDigest))
    ) ||
    !record(skill.files) ||
    Object.values(skill.files).some((v) => typeof v !== "string")
  )
    throw invalidResponse();
  return skill;
}

export function skillsResource(context: Context) {
  return {
    /** Read up to 32 drafts at once. Only changed documents include files. */
    listDrafts: (
      options: { known?: readonly DraftMarker[]; cursor?: string; signal?: AbortSignal } = {},
    ) =>
      pageRequest<Page<DraftSnapshot>>(async (cursor) => {
        const url = await account(context).root();
        if (options.known && (!Array.isArray(options.known) || options.known.length > 32))
          throw invalidArgument("Supply at most 32 draft markers.");
        const known = (options.known ?? []).map(({ workflowId, version, durableSeq }) => ({
          workflowId,
          version,
          durableSeq,
        }));
        const reply = await context.http.send({
          method: "POST",
          path: `${url}/learning/skill-draft-queries`,
          body: JSON.stringify({ known, cursor }),
          signal: options.signal,
          limit: 8 * 1024 * 1024,
        });
        if (!reply.ok) throw refusal(reply);
        return items(object<DraftSnapshot>("workflowId", "version", "durableSeq", "files"))(
          reply.data,
        );
      }, options.cursor),
    /** The current working draft. For execution use runtime.downloadSkillBundle. */
    getDraft: (id: string, options: { signal?: AbortSignal } = {}) =>
      context.get(path(id), {}, options.signal, (data) => validateFiles(data, id), fileLimit),
    /** Read exactly the published version referenced by a release checkpoint. */
    async getCheckpoint(
      id: string,
      checkpoint: { version: number; filesDigest: string; signal?: AbortSignal },
    ) {
      if (
        !record(checkpoint) ||
        !Number.isSafeInteger(checkpoint.version) ||
        checkpoint.version < 1
      )
        throw invalidArgument("version must be a positive whole number.");
      if (
        typeof checkpoint.filesDigest !== "string" ||
        !/^[a-f0-9]{64}$/u.test(checkpoint.filesDigest)
      )
        throw invalidArgument("filesDigest must be a lowercase SHA-256 digest.");
      const { version, filesDigest, signal } = checkpoint;
      return context.get(
        (root) => `${workflowPath(root, id)}/checkpoints/${version}`,
        { filesDigest },
        signal,
        (data): SkillCheckpoint => {
          const skill = validateFiles(data, id);
          if (
            skill.version !== version ||
            skill.filesDigest !== filesDigest ||
            !record(data) ||
            typeof data.reviewerId !== "string"
          )
            throw invalidResponse();
          return { ...skill, filesDigest, reviewerId: data.reviewerId };
        },
        fileLimit,
      );
    },
    /** Add or update files on the reviewed snapshot. Omitted paths stay unchanged. */
    async save(draft: SkillDraft, edits: Record<string, string>, options: WriteOptions) {
      if (
        !draft ||
        !record(draft.files) ||
        !Number.isSafeInteger(draft.version) ||
        !record(edits) ||
        !Object.keys(edits).length ||
        Object.values(edits).some((value) => typeof value !== "string")
      )
        throw invalidArgument("Supply the reviewed draft and at least one file edit.");
      return write(
        context,
        "PUT",
        path(draft.workflowId),
        { files: { ...draft.files, ...edits } },
        { ...options, expectedVersion: draft.version },
        receipt,
      );
    },
    listChanges: (id: string, options: PageOptions = {}) =>
      account(context).list<SkillChange>(
        path(id, "/changes"),
        options,
        () => ({}),
        items(
          object<SkillChange>(
            "changeId",
            "reason",
            "kind",
            "resultVersion",
            "affectsAuthoredContent",
          ),
        ),
      ),
    async getChange(id: string, changeId: string, options: { signal?: AbortSignal } = {}) {
      return account(context).get(
        path(id, `/changes/${segment(changeId, "changeId")}`),
        {},
        options.signal,
        object<SkillChangeDetail>("changeId", "reason", "before", "after", "evidence"),
        2 * fileLimit,
      );
    },
    /** Undo one edit or restore its resulting version as a new revision. */
    recover: (
      id: string,
      action: "undo" | "restore",
      changeId: string,
      options: ConditionalWriteOptions,
    ) => write(context, "POST", path(id, "/revisions"), { action, changeId }, options, receipt),
  };
}
