<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/learning-sdk-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/learning-sdk-light.svg">
  <img src=".github/assets/learning-sdk-light.svg" alt="Learning SDK" width="219">
</picture>

### Teach your agents from what your users already do.

<a href="https://www.npmjs.com/package/learning-sdk"><img src="https://img.shields.io/npm/v/learning-sdk?logo=npm&label=npm&logoColor=white&labelColor=232332&color=785E9F" alt="npm version"></a>
<a href="https://pypi.org/project/learning-sdk/"><img src="https://img.shields.io/pypi/v/learning-sdk?logo=pypi&label=pypi&logoColor=white&labelColor=232332&color=785E9F" alt="PyPI version"></a>
<a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-785E9F?labelColor=232332" alt="License: MIT"></a>

<a href="https://dashboard.operations.copilotkit.ai/early-access/learning?ref=learning_sdk_readme"><img src=".github/assets/early-access.svg" alt="Now in early access. Request access" width="278"></a>

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/trajectory-dark.png">
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/trajectory-light.png">
  <img src=".github/assets/trajectory-light.png" alt="The Learning app showing one Trajectory: a timeline of app events, messages and tool runs, with the user's and the agent's steps listed below and the linked Workflow, Evals and thread on the right." width="900">
</picture>

</div>

**The Learning SDK records how people really use your product and turns it into Workflows, Insights and Skills your agents can use.**

Capture product activity as Trajectories and submit redacted agent transcripts from your server. Review the evidence behind a Workflow, check whether users reached their goals and publish a version of the Skill for your agent. You can export linked agent runs from eligible sealed Trajectories as ATIF.

## How it fits together

- [Browser capture](packages/browser) runs in your app. It records what a signed-in user does, plus any events you log, as one Trajectory per session.
- [The server SDK](packages/server) holds your API key. It gives the browser a short-lived token and can send in agent transcripts.
- A Project key supports capture, evidence, Project reads and runtime delivery. An account token with the right permissions lets you review and edit Workflows, inspect Evals and publish Skills.

## Quickstart

Learning is in early access, and the SDK needs a Project API key from that access. [Join the waitlist](https://dashboard.operations.copilotkit.ai/early-access/learning?ref=learning_sdk_readme) to request it. With a key, install the SDK:

```sh
npm install learning-sdk
```

Create the SDK on your server with that key:

```ts
// lib/learning.ts
import { createLearningSdk } from "learning-sdk";

export const learning = createLearningSdk({ apiKey: process.env.LEARNING_API_KEY! });
```

Add a route that gives the signed-in user a capture token. The user ID comes from your own session, so the browser can't pick one for itself.

```ts
// app/api/learning-token/route.ts
export async function POST(request: Request) {
  const session = await auth();
  if (!session) return new Response(null, { status: 401 });

  const { token } = await learning.capture.createToken({
    userId: session.user.id,
    // The browser sends its last token back so a reconnect continues the same Trajectory.
    resume: (await request.text()) || undefined,
  });
  return new Response(token, { headers: { "cache-control": "no-store" } });
}
```

The Project key determines where Intelligence records the Trajectory. Once your organization enables Learning, Intelligence can use Trajectories that close in that Project during the active period. Withdrawing source access or erasing the app user’s data blocks that evidence.

Start capture once per signed-in session. Call `capture.end()` before signing out or switching accounts. Start a fresh capture after sign-in.

```ts
import { createCapture } from "learning-sdk/browser";

const capture = createCapture({
  token: (previous) =>
    fetch("/api/learning-token", { method: "POST", body: previous ?? "" }).then((r) => r.text()),
  onError: (error) => console.warn(error.code),
});

capture.log("reservation.changed", { change: "seat" });
```

The Trajectory closes when the user leaves. To close it sooner, call `capture.end()`.

If Desktop gave you a first-event setup ID, pass it as `setupTestId` to
`capture.createToken` for the intended test user's verified server session. Read it from server
configuration and never accept it from the browser. After the app saves the action, call
`learning.capture.createSetupOutcome({ userId, captureToken, eventName, fields })` on your server.
Get the user from the verified session. The browser can send its current capture token, but the
server must read the safe fields from its saved result. Return the SDK response to the browser
and call `capture.log(outcome.eventName, outcome.value)`. Desktop checks the saved event against
the server outcome and the SDK-issued Trajectory. Remove the setup ID after the test.

Is your server in Python? Use the [Python SDK](python/README.md) for the first two steps.

### React, Vue and Angular

The framework packages record page views, navigation and clicks for you. They use the same token route as above.

```sh
npm install @learning-sdk/react
```

```tsx
import { LearningProvider } from "@learning-sdk/react";

function AppRoot() {
  const { user } = useAuth();
  return (
    <LearningProvider key={user?.id} captureWhen={user}>
      <AppRoutes />
    </LearningProvider>
  );
}
```

Capture runs while `captureWhen` is truthy. The key starts a fresh session when the account changes. To log your own events, use `useLearningLog()`:

```ts
const log = useLearningLog();
log("export.requested", { format: "csv" });
```

[`@learning-sdk/vue`](packages/vue) and [`@learning-sdk/angular`](packages/angular) work the same way.

## Read the results

List the Workflows that Learning has found:

```ts
const { items, nextCursor } = await learning.workflows.list({ limit: 20 });
```

Or loop over every result and let the SDK fetch the pages:

```ts
for await (const insight of learning.insights.list({ workflowId: "checkout" })) {
  console.log(insight.finding);
}
```

Inspect individual attempts before interpreting a rate. Learning can use several runs to assess one goal. An unknown outcome stays out of the completion rate.

```ts
const metrics = await learning.workflows.getMetrics("checkout");
console.log(metrics.completionRate, metrics.completionUnknown);
for await (const attempt of learning.workflows.listAttempts("checkout")) {
  console.log(attempt.definitionVersion, attempt.completion);
}
```

## Review and publish one Skill

Use an account token on the server for review. Pass the draft version and digest into the preview. Ask the reviewer to approve that exact preview before publishing. Keep one idempotency key per decision.

```ts
const review = createLearningSdk({
  accessToken: getCurrentAccessToken,
  organizationId,
  projectId,
});
const draft = await review.skills.getDraft("checkout");
if (!draft.filesDigest) throw new Error("Wait for a completed draft.");
const change = {
  kind: "publish-skill",
  workflowId: draft.workflowId,
  expectedVersion: draft.version,
  filesDigest: draft.filesDigest,
} as const;
const preview = await review.releases.preview(change);
if (await approve(draft.files, preview)) {
  await review.releases.publish(change, {
    expectedRegistryRevision: preview.expectedRegistryRevision,
    reviewedManifestDigest: preview.manifestDigest,
    idempotencyKey: decisionId,
  });
}
```

Your app supplies `getCurrentAccessToken`, `approve` and a durable `decisionId`. If the service reports a conflict, fetch a fresh preview for review. For a lost reply retry with the same key, inputs and preconditions.

## Run a published Skill

Configure a runtime destination in Learning. Follow tracks the Project release head. Pin keeps a selected release until you change it. Use the runtime destination ID. Its owning agent may have a different ID.

```ts
const result = await learning.runtime.downloadSkillBundle(destinationId);
if (result.status === "downloaded") {
  await installReviewedBundle(result.bytes);
}
```

Your runtime handles installation. Check access again before reusing a bundle by sending its ETag as `ifNoneMatch` to the same destination. Reuse bytes only on `"not-modified"`. Stop serving the cached bundle if the request fails. A draft can differ from the release.

See the [server contract](docs/SERVER-CONTRACT.md) for Recording review, versioned edits, rollback, Evals, permissions and the breaking changes.

## Send agent transcripts

Submit redacted evidence under an authorized source. The Trajectory ID identifies the evidence within that source. Reusing a browser Trajectory ID alone does not link an agent run to it.

```ts
await learning.evidence.submit({
  sourceId: "support-agent",
  batchId: crypto.randomUUID(), // reuse the same ID if you retry
  trajectoryId,
  userId: session.user.id,
  format: "claude-code", // or "ag-ui", "atif", "codex", "otlp"
  content: redactedJsonl,
});
```

## Erase a user

```ts
await learning.users.erase(session.user.id);
```

## Packages

| Package | Use it for |
| --- | --- |
| [`learning-sdk`](packages/learning-sdk) | Everything. The root entry is the server SDK and the ATIF codec. `learning-sdk/browser` is the browser capture. |
| [`@learning-sdk/ag-ui`](packages/ag-ui) | Capture external agent threads from server-side AG-UI middleware or an async event stream. |
| [`@learning-sdk/server`](packages/server) | Only the server SDK. |
| [`@learning-sdk/browser`](packages/browser) | Only the browser capture (about 5 KiB gzipped). |
| [`@learning-sdk/react`](packages/react), [`vue`](packages/vue), [`angular`](packages/angular) | Automatic capture in framework apps. |
| [`@learning-sdk/atif`](packages/atif) | Only the ATIF v1.8 codec. |
| [`@learning-sdk/core`](packages/core) | `LearningError` and the page types the others share. |
| [`learning-sdk` on PyPI](python) | The server SDK for Python, sync and async. |

## Reference

- [TypeScript SDK](packages/learning-sdk/README.md)
- [Python SDK](python/README.md)
- [Server contract](docs/SERVER-CONTRACT.md)
- [Errors](docs/ERROR-CODES.md)

## Contributing

```sh
pnpm install
pnpm build
pnpm test        # unit tests
pnpm lint        # Biome
pnpm typecheck
```

Needs Node `^20.19.6` or `>=22.12.0` and pnpm 10. Design notes live in [docs/plans](docs/plans), and [the glossary](docs/internal/GLOSSARY.md) explains end user vs. user. To cut a release, see [Releasing](docs/internal/RELEASING.md).

## License

[MIT](LICENSE)
