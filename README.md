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

For almost any task you want an agent to do, someone already does it by hand every day. Agent evals and learning have only looked at one side: the agent's own runs. The Learning SDK records the other side. It captures what each signed-in user does in your product as a Trajectory, and takes evidence from your server, such as agent transcripts. Learning reads both and returns Workflows, Insights and Skills. Every Trajectory also exports as ATIF, so the data stays yours to use in evals or fine-tuning.

## How it fits together

- [Browser capture](packages/browser) runs in your app. It records what a signed-in user does, plus any events you log, as one Trajectory per session.
- [The server SDK](packages/server) holds your API key. It gives the browser a short-lived token and can send in agent transcripts.
- Learning turns both into Workflows, Insights and Skills, which you read back with the same server SDK.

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

Start capture once in the browser, for example in your root layout:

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
    <LearningProvider captureWhen={user}>
      <AppRoutes />
    </LearningProvider>
  );
}
```

Capture runs while `captureWhen` is truthy. To log your own events, use `useLearningLog()`:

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

Get the Skill for a Workflow, or export a Trajectory as ATIF:

```ts
const skill = await learning.skills.get("checkout");
const atif = await learning.trajectories.getAtif(trajectoryId);
```

## Send agent transcripts

If your agent keeps transcripts, send them from your server and attach them to the user's Trajectory:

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
| [`@learning-sdk/browser`](packages/browser) | Only the browser capture (under 5 KB gzipped). |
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
