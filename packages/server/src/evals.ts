import type { Page, PageOptions } from "@learning-sdk/core";
import { invalidResponse, record } from "@learning-sdk/core/internal";
import { account, type Context, write } from "./context.js";
import type {
  AttemptRef,
  ConditionalWriteOptions,
  RevisionRef,
  WorkflowAttempt,
  WriteOptions,
} from "./types.js";
import { invalidArgument, items, object, segment } from "./validate.js";
import { attempt, range, type TimeRange } from "./workflows.js";

export interface EvalRevision {
  suiteId: string;
  revision: number;
  name: string;
  caseCount: number;
}

export interface EvalObservations {
  attempts: number;
  completed: number;
  completionKnown: number;
  corrected: number;
  correctionKnown: number;
}

export interface EvalSuite extends EvalRevision {
  format: string | null;
  workflowCount: number;
  workflows: { id: string; name: string }[];
  observations?: EvalObservations;
}

export type EvalMapping = {
  caseId: string;
  criterionId: string;
  workflowId: string;
  target: string;
} & ({ path: "outcome"; occurrence?: never } | { path: "recovery"; occurrence?: AttemptRef });

export type EvalReview = {
  reviewer?: string | null;
  reviewedAt?: string | null;
  note?: string;
} & (
  | { verdict: "label-wrong"; expected: unknown }
  | { verdict: "confirmed" | "scorer-wrong"; expected?: never }
);

export interface EvalAttempt {
  id: string;
  output?: unknown;
  error?: string | null;
  toolErrors?: { tool: string; error: string; count: number }[];
  scores?: ({ criterionId: string; comment?: string } & (
    | { value: number; verdict?: "pass" | "fail" | "unassessed" }
    | { value: null; verdict?: "unassessed" }
  ))[];
  reviews?: EvalReview[];
  provenance?: Record<string, unknown>;
}

export interface EvalCase {
  id: string;
  name?: string;
  input: unknown;
  expected?: unknown;
  metadata?: Record<string, unknown>;
  split?: "teach" | "heldout" | "unknown";
  criteria?: {
    id: string;
    definition: unknown;
    evaluator?: { name: string; version?: string | null };
  }[];
  attempts?: EvalAttempt[];
}

export type EvalImport = { mappings?: EvalMapping[] } & (
  | { filename: string; content: string }
  | { name: string; cases: EvalCase[]; provenance?: Record<string, unknown> }
);

export interface EvalCaseView extends EvalCase {
  metadata: Record<string, unknown>;
  split: NonNullable<EvalCase["split"]>;
  criteria: NonNullable<EvalCase["criteria"]>;
  attempts: EvalAttempt[];
  mappings: (Omit<EvalMapping, "caseId" | "occurrence"> & { occurrence: AttemptRef | null })[];
}

export interface EvalCasePage extends Page<EvalCaseView>, EvalRevision {
  provenance: Record<string, unknown>;
}

export interface EvalCriterionRef {
  suiteId: string;
  revision: number;
  criterionRef: string;
}

export interface EvalCoverage {
  workflowId: string;
  name: string;
  acceptance: "accepted" | "suggested";
  coverage: "unknown" | "covered" | "partial" | "uncovered";
  /** Fetch further criteria with this cursor and the same Workflow and time window. */
  criteriaNextCursor?: string;
  criteria: (EvalCriterionRef &
    Pick<EvalMapping, "caseId" | "criterionId" | "path" | "target"> & {
      observations?: EvalObservations;
    })[];
  suggestions: {
    kind: "create-eval" | "add-recovery-case" | "add-missing-criterion";
    missing?: string[];
    occurrences: (AttemptRef & RevisionRef & { sourceEventIds: string[] })[];
  }[];
}

export interface EvalCoveragePage extends Page<EvalCoverage> {
  status: "available" | "unknown";
}

export interface EvalInsight {
  insightId: string;
  workflowId: string;
  workflowName: string;
  evalName: string;
  kind: "coverage-gap" | "missing-demonstration";
  title: string;
  description: string;
  dismissed: boolean;
}

function revisionPath(root: string, id: string, revision?: number) {
  const base = `${root}/learning/eval-suites/${segment(id, "suiteId")}/revisions`;
  if (revision === undefined) return base;
  if (!Number.isSafeInteger(revision) || revision < 1)
    throw invalidArgument("revision must be a positive whole number.");
  return `${base}/${revision}`;
}

const revisionDetails = object<EvalRevision>("suiteId", "revision", "name", "caseCount");

export function evalsResource(context: Context) {
  return {
    listSuites: (options: PageOptions = {}) =>
      account(context).list<EvalSuite>(
        (root) => `${root}/learning/eval-suites`,
        options,
        () => ({}),
        items(
          object<EvalSuite>(
            "suiteId",
            "revision",
            "name",
            "caseCount",
            "workflows",
            "workflowCount",
          ),
        ),
      ),
    listCases: (
      suiteId: string,
      revision: number,
      options: PageOptions & { caseId?: string } = {},
    ) =>
      account(context).list<EvalCaseView, EvalCasePage>(
        (root) => revisionPath(root, suiteId, revision),
        options,
        () => ({ caseId: options.caseId }),
        (data) => {
          const info = revisionDetails(data);
          if (
            info.suiteId !== suiteId ||
            info.revision !== revision ||
            !record(data) ||
            !record(data.provenance)
          )
            throw invalidResponse();
          const page = items(
            object<EvalCaseView>("id", "input", "criteria", "attempts", "mappings"),
            "cases",
          )(data);
          return {
            suiteId,
            revision,
            name: info.name,
            caseCount: info.caseCount,
            provenance: data.provenance,
            ...page,
          };
        },
        32 * 1024 * 1024,
      ),

    /** Workflow pages and the criteria within each Workflow have independent cursors. */
    listCoverage: (
      options: PageOptions & TimeRange & { workflowId?: string; criteriaCursor?: string } = {},
    ) =>
      account(context).list<EvalCoverage, EvalCoveragePage>(
        (root) => `${root}/learning/eval-coverage`,
        options,
        () => {
          if (options.criteriaCursor !== undefined && !options.workflowId)
            throw invalidArgument("criteriaCursor requires workflowId.");
          return {
            workflowId: options.workflowId,
            criteriaCursor: options.criteriaCursor,
            ...range(options),
          };
        },
        (data) => {
          if (!record(data) || (data.status !== "available" && data.status !== "unknown"))
            throw invalidResponse();
          return {
            status: data.status,
            ...items(object<EvalCoverage>("workflowId", "coverage", "criteria", "suggestions"))(
              data,
            ),
          };
        },
        8 * 1024 * 1024,
      ),
    /** Pass a criterion from the coverage response to inspect its production attempts. */
    listAttempts: (
      workflowId: string,
      criterion: EvalCriterionRef,
      options: PageOptions & TimeRange = {},
    ) =>
      account(context).list<WorkflowAttempt>(
        (root) => `${revisionPath(root, criterion.suiteId, criterion.revision)}/attempts`,
        options,
        () => ({ workflowId, criterionRef: criterion.criterionRef, ...range(options) }),
        items(attempt),
        8 * 1024 * 1024,
      ),
    importRevision: (
      suiteId: string,
      revision: number,
      content: EvalImport,
      options: WriteOptions,
    ) =>
      write(
        context,
        "POST",
        (root) => revisionPath(root, suiteId),
        { revision, content },
        options,
        revisionDetails,
        { request: 32 * 1024 * 1024 },
      ),
    async getInsights(options: { signal?: AbortSignal } = {}) {
      return account(context).get(
        (root) => `${root}/learning/eval-insights`,
        {},
        options.signal,
        (data) => {
          if (!record(data) || !Array.isArray(data.items)) throw invalidResponse();
          return data.items.map(
            object<EvalInsight>("insightId", "workflowId", "kind", "dismissed"),
          );
        },
      );
    },
    /** expectedVersion is 0 for a visible suggestion and 1 for a dismissed suggestion. */
    setDismissal: (insightId: string, dismissed: boolean, options: ConditionalWriteOptions) =>
      write(
        context,
        "PUT",
        (root) => `${root}/learning/eval-insights/${segment(insightId, "insightId")}/dismissal`,
        { dismissed },
        options,
        object<Pick<EvalInsight, "insightId" | "dismissed">>("insightId", "dismissed"),
      ),
  };
}
