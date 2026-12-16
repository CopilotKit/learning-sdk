# Changelog

Every package in this repository releases at one version: `learning-sdk` and the `@learning-sdk/*` packages on npm, and `learning-sdk` on PyPI.

Write notes for the next release under `## Unreleased`. **release / create-pr** turns that heading into the new version.

## Unreleased

Learning SDK v1. `createLearningSdk` for servers (capture tokens, evidence, sources, erasure, Workflows, Insights, Skills, the Project Graph and Trajectories), `createCapture` in `learning-sdk/browser` for live browser capture over WebSocket, and the ATIF codec. With managed Intelligence, a Project API key is the only option needed.

Add React, Vue, and Angular providers for authenticated Trajectory recording (`@learning-sdk/react`, `@learning-sdk/vue`, `@learning-sdk/angular`). Pass your existing user state to start capture. Record navigation and control activations automatically, and use the framework logger to add product events.

Add `@learning-sdk/ag-ui` to capture external agent conversations from server-side AG-UI middleware or an async event stream. Capture messages, tool calls and results, and custom events for Learning.

Server requests to Intelligence now send an `X-Learning-SDK` header, `learning-sdk-js/<version>` or `learning-sdk-py/<version>`, so Intelligence can tell which SDK build sent them. Browser capture is unchanged.
