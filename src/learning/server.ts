import { type AtifBundle, parseAtifBundle } from "../atif/index.js";
import { LearningError } from "../errors.js";
import {
  invalidResponse,
  type Page,
  type PageOptions,
  paginate,
  parsePage,
  record,
} from "../page.js";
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

/**
 * An Insight in the Project-wide list. `workflowId` is null for Insights about unnamed work, which
 * belong to no Workflow.
 */
export interface ProjectInsight extends Insight {
  workflowId: string | null;
}

/** Counts for one UTC day. `start` is the day's first instant. */
export interface WorkflowMetricBucket {
  start: string;
  total: number;
  completionKnown: number;
  completed: number;
  completionUnknown: number;
  correctionKnown: number;
  corrected: number;
  correctionUnknown: number;
}

/**
 * Counts over a time window. A rate is null while `total` is 0. `buckets` is present with
 * `bucket: "day"`: one entry per UTC day the window touches, empty days included.
 */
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
  buckets?: WorkflowMetricBucket[];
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

/**
 * What Learning knows about a Trajectory that was captured live. Absent means unknown, not
 * empty: the server sends it only with `learning-workflows:read` while Learning is enabled.
 */
export interface TrajectoryLearning {
  workflows: { workflowId: string; name: string }[];
  /** Shared Eval suites that map one of the Workflows. Never sent to a Project key. */
  evals?: {
    suiteId: string;
    name: string;
    revision: number;
    caseCount: number;
    caseIds: string[];
  }[];
  outcome: "complete" | "incomplete" | "unknown" | null;
  correction: "corrected" | "uncorrected" | "unknown" | null;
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
  learning?: TrajectoryLearning;
}

/** The filters of `listProjectTrajectories`. */
export interface TrajectoryFilter {
  /** Only sealed Trajectories. */
  closed?: boolean;
  search?: string;
  /** Included occurrences of this Workflow (needs `learning-workflows:read`). */
  workflowId?: string;
  /** Workflows mapped by this shared Eval suite (needs `learning-evals:read`). */
  evalSuiteId?: string;
  /** Needs `learning-workflows:read`. `unassessed` has no included occurrence. */
  outcome?: "complete" | "incomplete" | "unknown" | "unassessed";
  /** Start of the Trajectory, inclusive and exclusive. */
  start?: string | Date;
  end?: string | Date;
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
 * The server keeps sending a cursor after the last history page. Here a history page with
 * `hasMore: false` has `nextCursor: null`, so it ends a walk. A `since` page keeps its cursor,
 * which is what a poll resumes from, including after an empty page.
 */
export interface TrajectoryEventsPage extends Page<TrajectoryRecord> {
  throughCursor: string | null;
  hasMore: boolean;
}

/** A closed Trajectory as ATIF v1.8: one bundle per run, each with its receipt. `media` is empty. */
export interface AtifExport {
  bundles: AtifBundle[];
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

  const client = {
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
    /**
     * `listProjectInsights`: every current Insight of the Project that a readable assessment
     * backs, including Insights about unnamed work (`workflowId: null`), ordered by `insightId`.
     * `workflowId` keeps one Workflow's Insights. A cursor is bound to the filter and `limit` it
     * came from, so send the same ones with it. `nextCursor` is null on the last page.
     */
    listProjectInsights: async (
      options: PageOptions & { workflowId?: string } = {},
    ): Promise<Page<ProjectInsight>> =>
      read(
        `${learning}/insights`,
        { ...paging(options), workflowId: options.workflowId },
        options.signal,
        (data) => parsePage<ProjectInsight>(data),
      ),
    /**
     * Every current Project Insight, page by page. Keeps `workflowId` and `limit` the same on
     * each page, as the server's cursor requires, and stops at the last page.
     */
    iterateProjectInsights: (
      options: Omit<PageOptions, "cursor"> & { workflowId?: string } = {},
    ): AsyncGenerator<ProjectInsight, void, undefined> => {
      const { workflowId, ...paged } = options;
      return paginate((page) => client.listProjectInsights({ ...page, workflowId }), paged);
    },
    /**
     * `readMetrics`: completion and correction counts, for `start` (inclusive) to `end`
     * (exclusive). `bucket: "day"` adds per-day `buckets` and needs both times, at most 366 days apart.
     */
    readMetrics: async (
      workflowId: string,
      options: {
        start?: string | Date;
        end?: string | Date;
        bucket?: "day";
        signal?: AbortSignal;
      } = {},
    ): Promise<WorkflowMetrics> =>
      read(
        `${workflow(workflowId)}/metrics`,
        {
          start: timestamp(options.start, "start"),
          end: timestamp(options.end, "end"),
          bucket: options.bucket,
        },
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
      options: PageOptions & TrajectoryFilter = {},
    ): Promise<Page<TrajectorySummary>> =>
      read(
        `${root}/trajectories`,
        {
          ...paging(options),
          closed: options.closed ? "true" : undefined,
          search: options.search,
          workflowId: options.workflowId,
          evalSuiteId: options.evalSuiteId,
          outcome: options.outcome,
          start: timestamp(options.start, "start"),
          end: timestamp(options.end, "end"),
        },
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
     * `getProjectTrajectory` with `format=atif`: the closed, sealed Trajectory as ATIF v1.8, one
     * bundle per run. Each bundle is checked with `parseAtifBundle`, so `exportAtif` can pack it.
     *
     * An open Trajectory (or one whose seal is not yet stored) is `TRAJECTORY_NOT_SEALED`
     * (409, retryable): wait for the capture to finish and try again. An export over 32 runs or
     * 8 MiB is `TRAJECTORY_ATIF_TOO_LARGE` (413): read the events instead.
     */
    readTrajectoryAtif: async (trajectoryId: string, signal?: AbortSignal): Promise<AtifExport> =>
      read(
        `${root}/trajectories/${segment(trajectoryId, "trajectoryId")}`,
        { format: "atif" },
        signal,
        (data) => {
          const bundles = record(data) ? data.bundles : undefined;
          if (!Array.isArray(bundles) || bundles.length > 32) throw invalidResponse();
          try {
            return { bundles: bundles.map(parseAtifBundle) };
          } catch (cause) {
            // The server sent an export that the codec refuses: a bad reply, not a bad request.
            throw new LearningError("INVALID_RESPONSE", { status: 502, cause });
          }
        },
        9 * MiB,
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
          const ended = options.mode !== "since" && !hasMore;
          return { ...page, nextCursor: ended ? null : page.nextCursor, throughCursor, hasMore };
        },
        16 * MiB,
      ),
    /**
     * Every event of a Trajectory in history order. The walk pins `through` to the first page's
     * end, so events that arrive later do not move it. Pass `order: "desc"` for newest first.
     */
    iterateTrajectoryEvents: async function* (
      trajectoryId: string,
      options: Omit<PageOptions, "cursor"> & { order?: "asc" | "desc" } = {},
    ): AsyncGenerator<TrajectoryRecord, void, undefined> {
      let through: string | undefined;
      let cursor: string | undefined;
      do {
        const page: TrajectoryEventsPage = await client.listTrajectoryEvents(trajectoryId, {
          ...options,
          mode: "history",
          ...(cursor === undefined ? {} : { cursor }),
          ...(through === undefined ? {} : { through }),
        });
        yield* page.items;
        through ??= page.throughCursor ?? undefined;
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined);
    },
  };
  return client;
}

export type LearningClient = ReturnType<typeof createLearningClient>;
