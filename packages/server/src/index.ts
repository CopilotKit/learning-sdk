import { captureResource } from "./capture.js";
import { createContext, type LearningSdkOptions } from "./context.js";
import { evidenceResource, sourcesResource, usersResource } from "./evidence.js";
import {
  graphResource,
  insightsResource,
  skillsResource,
  trajectoriesResource,
  workflowsResource,
} from "./learning.js";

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
export type * from "./types.js";

/**
 * The Learning SDK for server code. With managed Intelligence, an API key is all it needs:
 *
 * ```ts
 * const learning = createLearningSdk({ apiKey: process.env.LEARNING_API_KEY! });
 * const { token } = await learning.capture.createToken({ userId: session.user.id });
 * for await (const workflow of learning.workflows.list()) console.log(workflow.name);
 * ```
 *
 * Every method throws LearningError.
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
    workflows: workflowsResource(context),
    insights: insightsResource(context),
    skills: skillsResource(context),
    /** The Project Graph. */
    graph: graphResource(context),
    trajectories: trajectoriesResource(context),
  };
}

export type LearningSdk = ReturnType<typeof createLearningSdk>;
