# Changelog

Every package in this repository releases at one version: `learning-sdk` and the `@learning-sdk/*` packages on npm, and `learning-sdk` on PyPI.

Write notes for the next release under `## Unreleased`. **release / create-pr** turns that heading into the new version.

## Unreleased

**Breaking changes for the Project API**

- Use `learningContainerIds` (`learning_container_ids`) in place of `learningSpaceIds` (`learning_space_ids`). Capture tokens bind the user, setup test and authorized memberships. Existing sessions without that binding start a new Trajectory.
- Use `workflows.listAttempts` and `WorkflowAttempt` in place of `listOccurrences` and `WorkflowOccurrence`. Python uses `list_attempts`. Inspect the current correction, the definition used for assessment and Eval coverage.
- Use `skills.getDraft` (`get_draft`) and `SkillDraft` for editing. Download published ZIPs with `runtime.downloadSkillBundle` (`download_skill_bundle`) for execution.
- Both server clients now support signed Desktop setup outcomes, Workflow graphs and editing, Recording inspection and withdrawal, versioned Skill edits and recovery, release previews, publication, rollback, destinations, settings and the Insight inbox.

Learning SDK v1. `createLearningSdk` for servers (capture tokens, evidence, sources, erasure, Workflows, Insights, Skills, the Project Graph and Trajectories), `createCapture` in `learning-sdk/browser` for live browser capture over WebSocket, and the ATIF codec. A Project API key is sufficient for capture. Use an account token for review and publication.

Add React, Vue, and Angular providers for authenticated Trajectory recording (`@learning-sdk/react`, `@learning-sdk/vue`, `@learning-sdk/angular`). Pass your existing user state to start capture. Record navigation and control activations automatically, and use the framework logger to add product events.

Add `@learning-sdk/ag-ui` to capture external agent conversations from server-side AG-UI middleware or an async event stream. Capture messages, tool calls and results, and custom events for Learning.
