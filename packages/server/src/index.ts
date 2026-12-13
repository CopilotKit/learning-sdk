import { captureResource } from "./capture.js";
import { createContext, type LearningSdkOptions } from "./context.js";
import {
  destinationsResource,
  releasesResource,
  runtimeResource,
  settingsResource,
} from "./delivery.js";
import { evalsResource } from "./evals.js";
import { evidenceResource, sourcesResource, usersResource } from "./evidence.js";
import { inboxResource, insightsResource } from "./insights.js";
import { graphResource, trajectoriesResource } from "./learning.js";
import { operationsResource, recordingsResource } from "./recordings.js";
import { skillsResource } from "./skills.js";
import { attemptsResource, workflowsResource } from "./workflows.js";

export {
  isLearningError,
  LearningError,
  type LearningErrorCode,
  learningErrorCodes,
  type Page,
  type PageOptions,
  type PageRequest,
} from "@learning-sdk/core";
export { type LearningSdkOptions, MANAGED_API_URL, MANAGED_WS_URL } from "./context.js";
export type * from "./delivery-types.js";
export type * from "./evals.js";
export type * from "./insights.js";
export type * from "./recordings.js";
export type * from "./skills.js";
export type * from "./types.js";
export type * from "./workflows.js";

/**
 * The Learning SDK for server code. Use a Project key for capture and Project reads.
 *
 * ```ts
 * const learning = createLearningSdk({ apiKey: process.env.LEARNING_API_KEY! });
 * const { token } = await learning.capture.createToken({ userId: session.user.id });
 * for await (const workflow of learning.workflows.list()) console.log(workflow.name);
 * ```
 *
 * Pass an account token and both scope IDs for review and publication. Failures raise LearningError.
 */
export function createLearningSdk(options: LearningSdkOptions) {
  const context = createContext(options);
  return {
    /** Capture tokens for the browser. */
    capture: captureResource(context),
    /** Submit and read evidence. */
    evidence: evidenceResource(context),
    /** Evidence sources: access, consent and health. */
    sources: sourcesResource(context),
    /** Your app's users: erasure. */
    users: usersResource(context),
    runtime: runtimeResource(context),
    releases: releasesResource(context),
    settings: settingsResource(context),
    destinations: destinationsResource(context),
    workflows: workflowsResource(context),
    attempts: attemptsResource(context),
    recordings: recordingsResource(context),
    operations: operationsResource(context),
    insights: insightsResource(context),
    inbox: inboxResource(context),
    evals: evalsResource(context),
    skills: skillsResource(context),
    /** The Project Graph. */
    graph: graphResource(context),
    trajectories: trajectoriesResource(context),
  };
}

export type LearningSdk = ReturnType<typeof createLearningSdk>;
