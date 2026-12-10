import type { AtifBundle } from "@learning-sdk/atif";
import type { Page } from "@learning-sdk/core";

// ---------------------------------------------------------------------------------------------
// Capture

export interface CaptureTokenRequest {
  /** Your app's user ID, from your verified session. Use the ID your CopilotKit runtime uses. */
  userId: string;
  /** A display name for the user. */
  userName?: string;
  /** Learning Spaces to add the Trajectory to. */
  learningSpaceIds?: string[];
  /**
   * The Desktop setup test ID, from server configuration for one approved test session.
   * Set it only for the intended signed-in tester. Leave it unset for ordinary capture.
   */
  setupTestId?: string;
  /**
   * The token the browser used before, if any. When it is a token this server minted for the
   * same user and its Trajectory is still open, the new token continues that Trajectory.
   * Anything else is ignored and a new Trajectory starts.
   */
  resume?: string | null;
  signal?: AbortSignal;
}

export interface CaptureToken {
  /** Pass this to `createCapture` in the browser. */
  token: string;
  trajectoryId: string;
  /** The browser must connect before this time. Later reconnects call your token function. */
  expiresAt: Date;
}

export type CaptureSetupFields = Record<string, string | number | boolean | null>;

export interface CaptureSetupOutcomeRequest {
  /** The user from your verified app server session. */
  userId: string;
  /** The test capture token minted for this user by your server. */
  captureToken: string;
  eventName: string;
  /** Safe identifying fields read from the saved business result. */
  fields: CaptureSetupFields;
  signal?: AbortSignal;
}

export interface CaptureSetupOutcome {
  eventName: string;
  value: CaptureSetupFields & { learningSetupProofId: string };
}

// ---------------------------------------------------------------------------------------------
// Evidence and sources

export type EvidenceFormat = "ag-ui" | "atif" | "claude-code" | "codex" | "otlp";

/** One redacted UTF-8 file. */
export interface EvidenceBatch {
  sourceId: string;
  /** Stable across retries. Sent as the Idempotency-Key. 1 to 128 visible ASCII characters. */
  batchId: string;
  trajectoryId: string;
  /** Your app's user ID, from your verified session. */
  userId: string;
  format: EvidenceFormat;
  content: string;
  gaps?: string[];
}

/** Names one sealed revision. A receipt or a listed revision can be passed directly. */
export interface RevisionRef {
  sourceId: string;
  trajectoryId: string;
  revisionId: string;
}

export interface EvidenceReceipt extends RevisionRef {
  batchId: string;
  /** All events through this revision, across every accepted file. */
  eventCount: number;
  sha256: string;
}

export interface EvidenceRevision extends RevisionRef {
  batchId: string;
  eventCount: number;
  sha256: string;
  rangeStart: number;
  cutoff: string;
  gaps: string[];
  format: string;
  converterVersion: string;
}

export interface EvidenceRange extends EvidenceRevision {
  sequence: number;
}

export interface EvidenceEvent {
  id: string;
  event: Record<string, unknown>;
}

export type SourceAccess = "granted" | "revoked";

export interface Source {
  sourceId: string;
  access: SourceAccess;
  lastSealedAt: string | null;
  lastStagedAt: string | null;
  pendingBatches: number;
  knownGaps: number;
  ownership: "self" | "project";
  /** The contributor's consent. */
  contributorAccess: SourceAccess;
  /** The operator's access setting. */
  operatorAccess: SourceAccess;
  canManage: boolean;
  actions: {
    withdrawConsent: boolean;
    grantConsent: boolean;
    disableOperator: boolean;
    enableOperator: boolean;
  };
}

// ---------------------------------------------------------------------------------------------
// Learning output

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
  /** The evidence revision the Workflow was found in. */
  source: RevisionRef | null;
}

export interface WorkflowOccurrence extends RevisionRef {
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

export interface WorkflowCitation extends RevisionRef {
  kind: "representative" | "contrary";
  eventId: string;
  matchedWorkflowId: string;
}

/** A page of citations, with the revision the Workflow was found in. */
export interface WorkflowCitationPage extends Page<WorkflowCitation> {
  source: RevisionRef | null;
}

export interface MetricCounts {
  total: number;
  completionKnown: number;
  completed: number;
  completionUnknown: number;
  correctionKnown: number;
  corrected: number;
  correctionUnknown: number;
}

export interface WorkflowMetrics extends MetricCounts {
  completionRate: number | null;
  correctionRate: number | null;
  /** Present with `bucket: "day"`. */
  buckets?: (MetricCounts & { start: string })[];
}

export interface Insight extends RevisionRef {
  insightId: string;
  /** Null for an Insight about work no Workflow names yet. */
  workflowId: string | null;
  kind: "procedure" | "capability" | "instrumentation";
  finding: string;
  sourceEventIds: string[];
  assessorVersion: string;
  graphRevision: number;
}

export interface Skill {
  workflowId: string;
  version: number;
  /** File path to content. */
  files: Record<string, string>;
  filesDigest: string | null;
}

export interface SkillCheckpoint {
  workflowId: string;
  version: number;
  files: Record<string, string>;
  filesDigest: string;
  /** The Intelligence account that reviewed this version. */
  reviewerId: string;
}

interface GraphEntryBase extends RevisionRef {
  shard: number;
  sourceEventIds: string[];
  assertionId?: string;
  writerId?: string;
  target?: string;
  supersedes?: string;
  citations?: (RevisionRef & { eventId: string })[];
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

/** A page of the Project Graph. Every page of one walk comes from the same `revision`. */
export interface GraphPage extends Page<GraphEntry> {
  revision: number;
}

// ---------------------------------------------------------------------------------------------
// Trajectories

/**
 * What Learning knows about a Trajectory. Absent means unknown, not empty: it is sent only with
 * `learning-workflows:read` while Learning is enabled.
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

export interface Trajectory {
  trajectoryId: string;
  projectId: string;
  /** Your app's user ID. */
  userId: string;
  userName: string | null;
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

export interface TrajectoryFilter {
  /** Only closed, sealed Trajectories. */
  closed?: boolean;
  search?: string;
  /** Trajectories with an included occurrence of this Workflow. */
  workflowId?: string;
  /** Trajectories in Workflows this shared Eval suite maps. */
  evalSuiteId?: string;
  /** `unassessed` has no included occurrence. */
  outcome?: "complete" | "incomplete" | "unknown" | "unassessed";
  /** When the Trajectory started: `start` inclusive, `end` exclusive. */
  start?: string | Date;
  end?: string | Date;
}

export interface TrajectoryEvent {
  eventId: string;
  trajectoryId: string;
  position: string;
  persistedAt: string;
  event: Record<string, unknown>;
}

/** A closed Trajectory as ATIF v1.8: one bundle per agent run. */
export interface TrajectoryAtif {
  bundles: AtifBundle[];
}
