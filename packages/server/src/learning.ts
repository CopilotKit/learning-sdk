import { parseAtifBundle } from "@learning-sdk/atif";
import { LearningError, type PageOptions } from "@learning-sdk/core";
import { invalidResponse, parsePage, record } from "@learning-sdk/core/internal";
import { isSetupEventName, setupTestIdSchema } from "./capture.js";
import { account, type Context } from "./context.js";
import type {
  GraphEntry,
  GraphPage,
  Trajectory,
  TrajectoryAtif,
  TrajectoryEvent,
  TrajectoryEventPage,
  TrajectoryFilter,
} from "./types.js";
import { invalidArgument, items, object, segment } from "./validate.js";
import { range } from "./workflows.js";

const MiB = 1024 * 1024;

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

export function trajectoriesResource(context: Context) {
  const path = (root: string, trajectoryId?: string) =>
    `${root}/trajectories${trajectoryId === undefined ? "" : `/${segment(trajectoryId, "trajectoryId")}`}`;
  return {
    list: (options: PageOptions & TrajectoryFilter = {}) =>
      (options.evalSuiteId === undefined ? context : account(context)).list<Trajectory>(
        (root) => path(root),
        options,
        () => ({
          closed: options.closed ? "true" : undefined,
          search: options.search,
          workflowId: options.workflowId,
          evalSuiteId: options.evalSuiteId,
          outcome: options.outcome,
          ...range(options),
        }),
        items(trajectory),
      ),

    get: (trajectoryId: string, options: { signal?: AbortSignal } = {}) =>
      context.get((root) => path(root, trajectoryId), {}, options.signal, trajectory),

    /**
     * A Trajectory's events in order, oldest first unless `order: "desc"`. A walk is pinned to the
     * events that existed when it started, so events that arrive later do not move it.
     */
    listEvents: (
      trajectoryId: string,
      options: PageOptions & { order?: "asc" | "desc"; through?: string } = {},
    ) =>
      context.list<TrajectoryEvent, TrajectoryEventPage>(
        (root) => `${path(root, trajectoryId)}/events`,
        options,
        (first) => ({
          mode: "history",
          order: options.order,
          through: options.through ?? first?.throughCursor ?? undefined,
        }),
        (data) => {
          const page = parsePage<TrajectoryEvent>(data, "records");
          const { throughCursor, hasMore } = data as { throughCursor?: unknown; hasMore?: unknown };
          if (
            !(throughCursor === null || typeof throughCursor === "string") ||
            typeof hasMore !== "boolean" ||
            (hasMore && (!page.nextCursor || !throughCursor))
          )
            throw invalidResponse();
          // The server keeps a cursor after the last history page. Drop it so a walk ends.
          return { ...page, throughCursor, nextCursor: hasMore ? page.nextCursor : null };
        },
        16 * MiB,
      ),

    /** Find the persisted event for a Desktop setup test with the account that can read it. */
    async getSetupEvent(
      setupTestId: string,
      eventName: string,
      options: { signal?: AbortSignal } = {},
    ) {
      if (
        typeof setupTestId !== "string" ||
        !setupTestIdSchema.test(setupTestId) ||
        !isSetupEventName(eventName)
      )
        throw invalidArgument("Use the test ID and event name from Desktop setup.");
      return account(context).get(
        (root) => `${root}/trajectory-setup-tests/${segment(setupTestId, "setupTestId")}`,
        { eventName },
        options.signal,
        (data) => {
          if (!record(data)) throw invalidResponse();
          if (data.record === null) return null;
          return object<TrajectoryEvent>(
            "eventId",
            "trajectoryId",
            "position",
            "persistedAt",
            "event",
          )(data.record);
        },
      );
    },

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
