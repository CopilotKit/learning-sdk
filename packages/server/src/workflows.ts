import type { PageOptions } from "@learning-sdk/core";
import { invalidResponse, record } from "@learning-sdk/core/internal";
import { account, type Context, write } from "./context.js";
import type {
  AttemptCorrection,
  AttemptRef,
  AttemptResult,
  ConditionalWriteOptions,
  RevisionRef,
  Workflow,
  WorkflowAcceptance,
  WorkflowAttempt,
  WorkflowCitation,
  WorkflowCitationPage,
  WorkflowCreate,
  WorkflowEdit,
  WorkflowGraph,
  WorkflowMetrics,
  WriteOptions,
} from "./types.js";
import { invalidArgument, items, object, segment, timestamp } from "./validate.js";

export const workflowPath = (root: string, id: string) =>
  `${root}/learning/workflows/${segment(id, "workflowId")}`;
const receipt = object<Pick<Workflow, "workflowId" | "version">>("workflowId", "version");
const workflowFields = object<Workflow>("workflowId", "version", "acceptance", "capabilities");
function workflow(data: unknown) {
  const value = workflowFields(data);
  if (
    !Array.isArray(value.capabilities) ||
    value.capabilities.some(
      (cap) =>
        !record(cap) ||
        typeof cap.name !== "string" ||
        (cap.capabilityRef !== undefined &&
          (typeof cap.capabilityRef !== "string" || !/^[a-f0-9]{64}$/u.test(cap.capabilityRef))),
    )
  )
    throw invalidResponse();
  return value;
}
export const attempt = object<WorkflowAttempt>(
  "occurrenceId",
  "assessmentId",
  "workflowId",
  "included",
  "completion",
  "correction",
  "reviewVersion",
);

export interface TimeRange {
  /** Inclusive UTC start. */
  start?: string | Date;
  /** Exclusive UTC end. */
  end?: string | Date;
}

export function range(options: TimeRange) {
  const start = timestamp(options.start, "start");
  const end = timestamp(options.end, "end");
  if (start && end && start >= end) throw invalidArgument("start must be before end.");
  return { start, end };
}

/** A receipt or citation can include other fields that do not belong in a source locator. */
function locator(source: RevisionRef | null | undefined) {
  if (!source) throw invalidArgument("A source revision is required.");
  const { sourceId, trajectoryId, revisionId } = source;
  return { sourceId, trajectoryId, revisionId };
}

function definition(input: WorkflowCreate | WorkflowEdit) {
  const { origin, name, description, outcome, conditions, humanDecisions, capabilities } = input;
  return { origin, name, description, outcome, conditions, humanDecisions, capabilities };
}

export function workflowsResource(context: Context) {
  return {
    list: (options: PageOptions & { search?: string } = {}) =>
      context.list<Workflow>(
        (root) => `${root}/learning/workflows`,
        options,
        () => ({ q: options.search }),
        items(workflow),
        8 * 1024 * 1024,
      ),
    get: (id: string, options: { signal?: AbortSignal } = {}) =>
      context.get((root) => workflowPath(root, id), {}, options.signal, workflow),
    getAcceptance: (id: string, options: { signal?: AbortSignal } = {}) =>
      context.get(
        (root) => `${workflowPath(root, id)}/acceptance`,
        {},
        options.signal,
        object<WorkflowAcceptance>("acceptance", "mergedInto", "version"),
      ),

    /** The reconciled procedure and its sources. Requires an account. */
    async getGraph(id: string, options: { signal?: AbortSignal } = {}) {
      return account(context).get(
        (root) => `${workflowPath(root, id)}/graph`,
        {},
        options.signal,
        object<WorkflowGraph>(
          "workflowId",
          "graphVersion",
          "activities",
          "transitions",
          "teaching",
          "uncertainties",
        ),
        8 * 1024 * 1024,
      );
    },

    async create(input: WorkflowCreate, options: WriteOptions) {
      return write(
        context,
        "POST",
        (root) => `${root}/learning/workflows`,
        {
          ...definition(input),
          workflowId: input.workflowId,
          source: input.origin === "recording" ? locator(input.source) : undefined,
        },
        options,
        receipt,
      );
    },
    /** Preserve references when renaming capabilities. An empty list removes every capability. */
    async save(id: string, input: WorkflowEdit, options: ConditionalWriteOptions) {
      if (!Array.isArray(input?.capabilities))
        throw invalidArgument("Supply all capabilities when saving a Workflow.");
      return write(
        context,
        "PUT",
        (root) => workflowPath(root, id),
        {
          ...definition(input),
          source: input.origin === "discovered" ? locator(input.source) : undefined,
        },
        options,
        receipt,
      );
    },
    /** Permanently remove a Workflow. Affected releases become unavailable. */
    withdraw: (id: string, options: ConditionalWriteOptions) =>
      write(
        context,
        "DELETE",
        (root) => workflowPath(root, id),
        undefined,
        options,
        () => undefined,
      ),
    setAcceptance: (
      id: string,
      acceptance: "accepted" | "dismissed",
      options: ConditionalWriteOptions,
    ) =>
      write(
        context,
        "PUT",
        (root) => `${workflowPath(root, id)}/acceptance`,
        { acceptance },
        options,
        receipt,
      ),
    merge: (id: string, destinationWorkflowId: string, options: ConditionalWriteOptions) =>
      write(
        context,
        "POST",
        (root) => `${workflowPath(root, id)}/merges`,
        { destinationWorkflowId },
        options,
        receipt,
      ),

    /** A goal is one attempt even if its evidence spans several runs. */
    listAttempts: (
      id: string,
      options: PageOptions & TimeRange & { inclusion?: "included" | "excluded" } = {},
    ) =>
      context.list<WorkflowAttempt>(
        (root) => `${workflowPath(root, id)}/occurrences`,
        options,
        () => ({ ...range(options), inclusion: options.inclusion }),
        items(attempt),
        8 * 1024 * 1024,
      ),
    listCitations: (id: string, options: PageOptions = {}) =>
      context.list<WorkflowCitation, WorkflowCitationPage>(
        (root) => `${workflowPath(root, id)}/evidence`,
        options,
        () => ({}),
        (data) => {
          const page = items(
            object<WorkflowCitation>("eventId", "sourceId", "trajectoryId", "revisionId"),
            "citations",
          )(data);
          if (!record(data) || !(data.source === null || record(data.source)))
            throw invalidResponse();
          return { ...page, source: data.source as unknown as RevisionRef | null };
        },
      ),
    /** Unknown rates are null. Daily buckets require both bounds, at most 366 days apart. */
    getMetrics: async (
      id: string,
      options: TimeRange & { bucket?: "day"; signal?: AbortSignal } = {},
    ) =>
      context.get(
        (root) => `${workflowPath(root, id)}/metrics`,
        { ...range(options), bucket: options.bucket },
        options.signal,
        object<WorkflowMetrics>("total", "completionRate", "correctionRate"),
      ),
  };
}

export function attemptsResource(context: Context) {
  const path =
    ({ assessmentId, occurrenceId }: AttemptRef) =>
    (root: string) =>
      `${root}/learning/assessments/${segment(assessmentId, "assessmentId")}/occurrences/${segment(occurrenceId, "occurrenceId")}/correction`;
  return {
    async getCorrection(at: AttemptRef, options: { signal?: AbortSignal } = {}) {
      return account(context).get(
        path(at),
        {},
        options.signal,
        object<AttemptCorrection>(
          "version",
          "included",
          "correction",
          "completion",
          "reason",
          "reviewerId",
          "reviewedAt",
        ),
      );
    },
    /** Use the previous correction's version or the attempt's reviewVersion. */
    correct: (
      at: AttemptRef,
      { included, completion, correction, reason }: AttemptResult & { reason: string },
      options: ConditionalWriteOptions,
    ) =>
      write(
        context,
        "PUT",
        path(at),
        { included, completion, correction, reason },
        options,
        object<AttemptRef & { version: number; graphRevision: number }>(
          "assessmentId",
          "occurrenceId",
          "version",
          "graphRevision",
        ),
      ),
  };
}
