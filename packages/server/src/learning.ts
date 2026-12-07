import { parseAtifBundle } from "@learning-sdk/atif";
import { LearningError, type Page, type PageOptions } from "@learning-sdk/core";
import { invalidResponse, parsePage, record } from "@learning-sdk/core/internal";
import type { Context } from "./context.js";
import type {
  GraphEntry,
  GraphPage,
  Insight,
  RevisionRef,
  Skill,
  SkillCheckpoint,
  Trajectory,
  TrajectoryAtif,
  TrajectoryEvent,
  TrajectoryFilter,
  Workflow,
  WorkflowCitation,
  WorkflowCitationPage,
  WorkflowMetrics,
  WorkflowOccurrence,
} from "./types.js";
import { invalidArgument, segment, timestamp } from "./validate.js";

const MiB = 1024 * 1024;

/** Checks the fields the SDK depends on. The rest follow the contract. */
const object =
  <T>(...required: string[]) =>
  (data: unknown): T => {
    if (!record(data) || required.some((key) => !(key in data))) throw invalidResponse();
    return data as T;
  };

const items =
  <T>(parse: (value: unknown) => T, key = "items") =>
  (data: unknown): Page<T> => {
    const page = parsePage<unknown>(data, key);
    return { items: page.items.map(parse), nextCursor: page.nextCursor };
  };

const workflow = object<Workflow>("workflowId", "version", "acceptance");

export function workflowsResource(context: Context) {
  const path = (root: string, workflowId?: string) =>
    `${root}/learning/workflows${workflowId === undefined ? "" : `/${segment(workflowId, "workflowId")}`}`;
  return {
    list: (options: PageOptions = {}) =>
      context.list<Workflow>(
        (root) => path(root),
        options,
        () => ({}),
        items(workflow),
      ),

    get: (workflowId: string, options: { signal?: AbortSignal } = {}) =>
      context.get((root) => path(root, workflowId), {}, options.signal, workflow),

    /** Where the Workflow was observed, with completion and correction. */
    listOccurrences: (workflowId: string, options: PageOptions = {}) =>
      context.list<WorkflowOccurrence>(
        (root) => `${path(root, workflowId)}/occurrences`,
        options,
        () => ({}),
        items(object<WorkflowOccurrence>("occurrenceId", "workflowId")),
      ),

    /** The evidence that supports, or contradicts, the Workflow. */
    listCitations: (workflowId: string, options: PageOptions = {}) =>
      context.list<WorkflowCitation, WorkflowCitationPage>(
        (root) => `${path(root, workflowId)}/evidence`,
        options,
        () => ({}),
        (data) => {
          const page = parsePage<WorkflowCitation>(data, "citations");
          const source = (data as { source?: RevisionRef | null }).source ?? null;
          return { ...page, source };
        },
      ),

    /**
     * Completion and correction counts from `start` (inclusive) to `end` (exclusive).
     * `bucket: "day"` adds per-day `buckets` and needs both times, at most 366 days apart.
     */
    getMetrics: async (
      workflowId: string,
      options: {
        start?: string | Date;
        end?: string | Date;
        bucket?: "day";
        signal?: AbortSignal;
      } = {},
    ) =>
      context.get(
        (root) => `${path(root, workflowId)}/metrics`,
        {
          start: timestamp(options.start, "start"),
          end: timestamp(options.end, "end"),
          bucket: options.bucket,
        },
        options.signal,
        object<WorkflowMetrics>("total", "completionRate", "correctionRate"),
      ),
  };
}

export function insightsResource(context: Context) {
  return {
    /**
     * The Project's current Insights, ordered by `insightId`. `workflowId` keeps one Workflow's.
     * An Insight about work no Workflow names yet has `workflowId: null`.
     */
    list: (options: PageOptions & { workflowId?: string } = {}) =>
      context.list<Insight>(
        (root) => `${root}/learning/insights`,
        options,
        // The server binds a cursor to the filter and limit, so every page sends the same ones.
        () => ({ workflowId: options.workflowId }),
        items((value) => {
          const insight = object<Insight>("insightId", "finding")(value);
          return { ...insight, workflowId: insight.workflowId ?? null };
        }),
      ),
  };
}

export function skillsResource(context: Context) {
  const path = (root: string, workflowId: string) =>
    `${root}/learning/workflows/${segment(workflowId, "workflowId")}`;
  return {
    /** The current Skill files Learning drafted for a Workflow. */
    get: (workflowId: string, options: { signal?: AbortSignal } = {}) =>
      context.get(
        (root) => `${path(root, workflowId)}/skill`,
        {},
        options.signal,
        object<Skill>("workflowId", "version", "files", "filesDigest"),
        16 * MiB,
      ),

    /**
     * A reviewed version of the Skill. `filesDigest` is the digest of the files you expect, for
     * example a Skill's `filesDigest`; the server refuses a version whose files differ.
     */
    getCheckpoint: async (
      workflowId: string,
      checkpoint: { version: number; filesDigest: string; signal?: AbortSignal },
    ) => {
      if (
        !record(checkpoint) ||
        !Number.isSafeInteger(checkpoint.version) ||
        checkpoint.version < 0
      )
        throw invalidArgument("version must be a whole number.");
      if (typeof checkpoint.filesDigest !== "string" || checkpoint.filesDigest.length === 0)
        throw invalidArgument("filesDigest is required.");
      return context.get(
        (root) => `${path(root, workflowId)}/checkpoints/${checkpoint.version}`,
        { filesDigest: checkpoint.filesDigest },
        checkpoint.signal,
        object<SkillCheckpoint>("workflowId", "version", "files", "filesDigest", "reviewerId"),
        16 * MiB,
      );
    },
  };
}

export function graphResource(context: Context) {
  return {
    /**
     * The Project Graph's entries, from the newest revision unless you pass one. Every page of
     * one walk is read from the first page's `revision`.
     */
    list: (options: PageOptions & { revision?: number } = {}) =>
      context.list<GraphEntry, GraphPage>(
        (root) => `${root}/learning/project-graph`,
        options,
        (first) => ({ revision: options.revision ?? first?.revision }),
        (data) => {
          const page = parsePage<GraphEntry>(data, "entries");
          const { revision } = data as { revision?: unknown };
          if (!Number.isSafeInteger(revision)) throw invalidResponse();
          return { ...page, revision: revision as number };
        },
        4 * MiB,
      ),
  };
}

/** The wire names the app user `endUserId`. The public API calls it `userId`. */
function trajectory(value: unknown): Trajectory {
  const data = object<Record<string, unknown>>("trajectoryId", "endUserId", "eventCount")(value);
  const { endUserId, endUserName, ...rest } = data;
  return {
    ...(rest as Omit<Trajectory, "userId" | "userName">),
    userId: endUserId as string,
    userName: (endUserName as string | null | undefined) ?? null,
  };
}

/** The end of the history window each first page saw. Later pages of a walk send it back. */
const historyEnd = new WeakMap<Page<TrajectoryEvent>, string>();

export function trajectoriesResource(context: Context) {
  const path = (root: string, trajectoryId?: string) =>
    `${root}/trajectories${trajectoryId === undefined ? "" : `/${segment(trajectoryId, "trajectoryId")}`}`;
  return {
    list: (options: PageOptions & TrajectoryFilter = {}) =>
      context.list<Trajectory>(
        (root) => path(root),
        options,
        () => ({
          closed: options.closed ? "true" : undefined,
          search: options.search,
          workflowId: options.workflowId,
          evalSuiteId: options.evalSuiteId,
          outcome: options.outcome,
          start: timestamp(options.start, "start"),
          end: timestamp(options.end, "end"),
        }),
        items(trajectory),
      ),

    get: (trajectoryId: string, options: { signal?: AbortSignal } = {}) =>
      context.get((root) => path(root, trajectoryId), {}, options.signal, trajectory),

    /**
     * A Trajectory's events in order, oldest first unless `order: "desc"`. A walk is pinned to the
     * events that existed when it started, so events that arrive later do not move it.
     */
    listEvents: (trajectoryId: string, options: PageOptions & { order?: "asc" | "desc" } = {}) =>
      context.list<TrajectoryEvent>(
        (root) => `${path(root, trajectoryId)}/events`,
        options,
        (first) => ({
          mode: "history",
          order: options.order,
          through: first === undefined ? undefined : historyEnd.get(first),
        }),
        (data) => {
          const page = parsePage<TrajectoryEvent>(data, "records");
          const { throughCursor, hasMore } = data as { throughCursor?: unknown; hasMore?: unknown };
          if (
            !(throughCursor === null || typeof throughCursor === "string") ||
            typeof hasMore !== "boolean"
          )
            throw invalidResponse();
          // The server keeps a cursor after the last history page. Drop it so a walk ends.
          const result = { ...page, nextCursor: hasMore ? page.nextCursor : null };
          if (throughCursor !== null) historyEnd.set(result, throughCursor);
          return result;
        },
        16 * MiB,
      ),

    /**
     * A closed, sealed Trajectory as ATIF v1.8, one bundle per agent run. Each bundle is checked,
     * so `exportAtif` from `@learning-sdk/atif` can pack it. A Trajectory that is not sealed yet
     * is TRAJECTORY_NOT_SEALED (retryable); an export over 32 runs or 8 MiB is
     * TRAJECTORY_TOO_LARGE: read the events instead.
     */
    getAtif: (trajectoryId: string, options: { signal?: AbortSignal } = {}) =>
      context.get(
        (root) => path(root, trajectoryId),
        { format: "atif" },
        options.signal,
        (data): TrajectoryAtif => {
          const bundles = record(data) ? data.bundles : undefined;
          if (!Array.isArray(bundles) || bundles.length > 32) throw invalidResponse();
          try {
            return { bundles: bundles.map(parseAtifBundle) };
          } catch (cause) {
            // The server sent an export the codec refuses: a bad reply, not a bad request.
            throw new LearningError("INVALID_RESPONSE", { cause });
          }
        },
        9 * MiB,
      ),
  };
}
