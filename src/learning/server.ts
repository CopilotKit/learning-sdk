import { invalidResponse, type Page, type PageOptions, parsePage, record } from "../page.js";
import { createProject, invalidRequest, type ProjectConfig, segment } from "../project.js";

export type { Credential } from "../api.js";
export { LearningError, type LearningErrorCode } from "../errors.js";
export { type Page, type PageOptions, paginate } from "../page.js";

/** Names one sealed evidence revision. */
export interface EvidenceLocator {
  sourceId: string;
  trajectoryId: string;
  revisionId: string;
}

export interface Workflow {
  workflowId: string;
  version: number;
  acceptance: "accepted" | "suggested" | "merged";
  mergedInto: string | null;
  origin: "description" | "recording" | "discovered";
  name: string;
  description: string;
  outcome: string;
  conditions: string[];
  humanDecisions: string[];
  /** The evidence revision the Workflow was found in, when there is one. */
  source: EvidenceLocator | null;
}

export interface WorkflowAcceptance {
  acceptance: Workflow["acceptance"];
  mergedInto: string | null;
  version: number;
}

export interface WorkflowOccurrence extends EvidenceLocator {
  workflowId: string;
  matchedWorkflowId: string;
  assessmentId: string;
  occurrenceId: string;
  graphRevision: number;
  sourceEventIds: string[];
  observedAt: string;
  completion: "completed" | "incomplete" | "unknown";
  correction: "corrected" | "uncorrected" | "unknown";
  included: boolean;
  reviewVersion: number;
}

export interface WorkflowCitation extends EvidenceLocator {
  kind: "representative" | "contrary";
  eventId: string;
  matchedWorkflowId: string;
}

/** `items` are the citations (`citations` on the wire). */
export interface WorkflowEvidence extends Page<WorkflowCitation> {
  source: EvidenceLocator | null;
}

export interface Insight extends EvidenceLocator {
  insightId: string;
  kind: "procedure" | "capability" | "instrumentation";
  finding: string;
  sourceEventIds: string[];
  assessorVersion: string;
  graphRevision: number;
}

/** Counts over a time window. A rate is null while `total` is 0. */
export interface WorkflowMetrics {
  total: number;
  completionKnown: number;
  completed: number;
  completionUnknown: number;
  correctionKnown: number;
  corrected: number;
  correctionUnknown: number;
  completionRate: number | null;
  correctionRate: number | null;
}

/** A Skill's files, by path. `filesDigest` is null while the draft has no files. */
export interface SkillDraft {
  workflowId: string;
  version: number;
  files: Record<string, string>;
  filesDigest: string | null;
}

export interface SkillCheckpoint {
  workflowId: string;
  version: number;
  files: Record<string, string>;
  filesDigest: string;
  reviewerId: string;
}

interface GraphEntryBase extends EvidenceLocator {
  shard: number;
  sourceEventIds: string[];
  assertionId?: string;
  writerId?: string;
  target?: string;
  supersedes?: string;
  citations?: (EvidenceLocator & { eventId: string })[];
  localEventIds?: string[];
}

export type GraphEntry = GraphEntryBase &
  (
    | {
        kind: "action";
        actionId: string;
        action: string;
        outcome: "confirmed" | "failed" | "unknown";
        result: string;
      }
    | { kind: "edge"; fromEventId: string; toEventId: string; relation: string }
    | { kind: "gap"; reason: string }
    | { kind: "state"; stateKey: string; title: string; description: string }
    | {
        kind: "occurrence-correction";
        occurrenceId: string;
        assessmentId: string;
        included: boolean;
        completion: WorkflowOccurrence["completion"];
        correction: WorkflowOccurrence["correction"];
        reason: string;
      }
  );

/** One page of the Project Graph at `revision`. `items` are the entries (`entries` on the wire). */
export interface ProjectGraphPage extends Page<GraphEntry> {
  revision: number;
}

export interface TrajectorySummary {
  trajectoryId: string;
  projectId: string;
  endUserId: string;
  endUserName: string | null;
  createdAt: string;
  firstEventAt: string | null;
  lastEventAt: string | null;
  closure?: {
    closedAt: string;
    reason: "explicit_finish" | "reconnect_timeout";
    linkedEvidenceAvailable: boolean;
  } | null;
  eventCount: number;
  droppedCount: number;
  rejectedCount: number;
}

export interface TrajectoryRecord {
  eventId: string;
  trajectoryId: string;
  position: string;
  persistedAt: string;
  event: Record<string, unknown>;
}

/**
 * One page of a Trajectory's events. `items` are the records (`records` on the wire).
 * `throughCursor` pins later history pages to the first page's end. `hasMore` is true while more remain.
 */
export interface TrajectoryEventsPage extends Page<TrajectoryRecord> {
  throughCursor: string | null;
  hasMore: boolean;
}

export type LearningClientConfig = ProjectConfig;

const MiB = 1024 * 1024;
const isDate = (value: unknown): value is Date => value instanceof Date;

function timestamp(value: string | Date | undefined, name: string): string | undefined {
  if (value === undefined) return undefined;
  const parsed = isDate(value) ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) throw invalidRequest(`${name} is not a valid time.`);
  return parsed.toISOString();
}

const object =
  <T>(...required: string[]) =>
  (data: unknown): T => {
    if (!record(data) || required.some((key) => !(key in data))) throw invalidResponse();
    return data as T;
  };

/**
 * Reads of the Learning output for one Project: Workflows, Insights, Skills, the Project Graph
 * and Trajectories. Every method is a GET and throws LearningError.
 *
 * A Project key reads these for its own Project, as do user, CLI and federated tokens (pass a
 * token provider, `apiKey: () => token`). A Project key never reads a Recording, and the SDK
 * has no Recording reads (docs/SERVER-CONTRACT.md).
 */
export function createLearningClient(config: LearningClientConfig) {
  const { root, read } = createProject(config);
  const learning = `${root}/learning`;
  const workflow = (id: string) => `${learning}/workflows/${segment(id, "workflowId")}`;
  const paging = (options: PageOptions = {}) => ({ cursor: options.cursor, limit: options.limit });

  return {
    /** `listWorkflows` */
    listWorkflows: async (options?: PageOptions): Promise<Page<Workflow>> =>
      read(`${learning}/workflows`, paging(options), options?.signal, (data) =>
        parsePage<Workflow>(data),
      ),
    /** `readWorkflow` */
    readWorkflow: async (workflowId: string, signal?: AbortSignal): Promise<Workflow> =>
      read(
        workflow(workflowId),
        {},
        signal,
        object<Workflow>("workflowId", "version", "acceptance"),
      ),
    /** `readWorkflowAcceptance` */
    readWorkflowAcceptance: async (
      workflowId: string,
      signal?: AbortSignal,
    ): Promise<WorkflowAcceptance> =>
      read(
        `${workflow(workflowId)}/acceptance`,
        {},
        signal,
        object<WorkflowAcceptance>("acceptance", "mergedInto", "version"),
      ),
    /** `listOccurrences` */
    listOccurrences: async (
      workflowId: string,
      options?: PageOptions,
    ): Promise<Page<WorkflowOccurrence>> =>
      read(`${workflow(workflowId)}/occurrences`, paging(options), options?.signal, (data) =>
        parsePage<WorkflowOccurrence>(data),
      ),
    /** `readWorkflowEvidence`: the citations behind a Workflow. */
    readWorkflowEvidence: async (
      workflowId: string,
      options?: PageOptions,
    ): Promise<WorkflowEvidence> =>
      read(`${workflow(workflowId)}/evidence`, paging(options), options?.signal, (data) => {
        const page = parsePage<WorkflowCitation>(data, "citations");
        return { source: (data as { source?: EvidenceLocator | null }).source ?? null, ...page };
      }),
    /** `listInsights`: the Insights found for a Workflow. */
    listInsights: async (workflowId: string, options?: PageOptions): Promise<Page<Insight>> =>
      read(`${workflow(workflowId)}/insights`, paging(options), options?.signal, (data) =>
        parsePage<Insight>(data),
      ),
    /** `readMetrics`: completion and correction counts, for `start` (inclusive) to `end` (exclusive). */
    readMetrics: async (
      workflowId: string,
      options: { start?: string | Date; end?: string | Date; signal?: AbortSignal } = {},
    ): Promise<WorkflowMetrics> =>
      read(
        `${workflow(workflowId)}/metrics`,
        { start: timestamp(options.start, "start"), end: timestamp(options.end, "end") },
        options.signal,
        object<WorkflowMetrics>("total", "completionRate", "correctionRate"),
      ),
    /** `readSkillDraft`: the current Skill files for a Workflow. */
    readSkillDraft: async (workflowId: string, signal?: AbortSignal): Promise<SkillDraft> =>
      read(
        `${workflow(workflowId)}/skill`,
        {},
        signal,
        object<SkillDraft>("workflowId", "version", "files", "filesDigest"),
        16 * MiB,
      ),
    /** `readSkillCheckpoint`: a reviewed version of the Skill files. Pass the digest you expect. */
    readSkillCheckpoint: async (
      workflowId: string,
      checkpoint: { version: number; filesDigest: string; signal?: AbortSignal },
    ): Promise<SkillCheckpoint> => {
      if (!Number.isSafeInteger(checkpoint.version) || checkpoint.version < 0)
        throw invalidRequest("version is invalid.");
      return read(
        `${workflow(workflowId)}/checkpoints/${checkpoint.version}`,
        { filesDigest: checkpoint.filesDigest },
        checkpoint.signal,
        object<SkillCheckpoint>("workflowId", "version", "files", "filesDigest", "reviewerId"),
        16 * MiB,
      );
    },
    /**
     * `readProjectGraph`: the graph's entries, newest revision by default. For later pages pass
     * the same `revision` that the first page reported, with the `cursor`.
     */
    readProjectGraph: async (
      options: PageOptions & { revision?: number } = {},
    ): Promise<ProjectGraphPage> =>
      read(
        `${learning}/project-graph`,
        { ...paging(options), revision: options.revision },
        options.signal,
        (data) => {
          const page = parsePage<GraphEntry>(data, "entries");
          const { revision } = data as { revision?: unknown };
          if (!Number.isSafeInteger(revision)) throw invalidResponse();
          return { revision: revision as number, ...page };
        },
        4 * MiB,
      ),

    /** `listProjectTrajectories`. `closed: true` lists only sealed Trajectories. */
    listTrajectories: async (
      options: PageOptions & { closed?: boolean; search?: string } = {},
    ): Promise<Page<TrajectorySummary>> =>
      read(
        `${root}/trajectories`,
        { ...paging(options), closed: options.closed ? "true" : undefined, search: options.search },
        options.signal,
        (data) => parsePage<TrajectorySummary>(data),
      ),
    /** `getProjectTrajectory` */
    readTrajectory: async (
      trajectoryId: string,
      signal?: AbortSignal,
    ): Promise<TrajectorySummary> =>
      read(
        `${root}/trajectories/${segment(trajectoryId, "trajectoryId")}`,
        {},
        signal,
        object<TrajectorySummary>("trajectoryId", "endUserId", "eventCount"),
      ),
    /**
     * `listTrajectoryEvents`. History mode reads from the start, or newest first with
     * `order: "desc"`. Pass the first page's `throughCursor` as `through` on later history pages.
     */
    listTrajectoryEvents: async (
      trajectoryId: string,
      options: PageOptions & {
        mode?: "history" | "since";
        order?: "asc" | "desc";
        through?: string;
      } = {},
    ): Promise<TrajectoryEventsPage> =>
      read(
        `${root}/trajectories/${segment(trajectoryId, "trajectoryId")}/events`,
        { ...paging(options), mode: options.mode, order: options.order, through: options.through },
        options.signal,
        (data) => {
          const page = parsePage<TrajectoryRecord>(data, "records");
          const { throughCursor, hasMore } = data as { throughCursor?: unknown; hasMore?: unknown };
          if (
            !(throughCursor === null || typeof throughCursor === "string") ||
            typeof hasMore !== "boolean"
          )
            throw invalidResponse();
          return { ...page, throughCursor, hasMore };
        },
        16 * MiB,
      ),
  };
}

export type LearningClient = ReturnType<typeof createLearningClient>;
