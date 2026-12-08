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

<a href="https://go.copilotkit.ai/learning-early-access-signup"><img src=".github/assets/early-access.svg" alt="Now in early access. Request access" width="255"></a>

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/trajectory-dark.png">
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/trajectory-light.png">
  <img src=".github/assets/trajectory-light.png" alt="The Learning app showing one Trajectory: a timeline of app events, messages and tool runs, with the user's and the agent's steps listed below and the linked Workflow, Evals and thread on the right." width="900">
</picture>

</div>

**The Learning SDK records how people really use your product and turns it into Workflows, Insights and Skills your agents can use.**

For almost any task you want an agent to do, someone already does it by hand every day. Agent evals and learning have only looked at one side: the agent's own runs. The Learning SDK records the other side. It captures what each signed-in user does in your product as a Trajectory, and takes evidence from your server, such as agent transcripts. Learning reads both and returns Workflows, Insights and Skills. Every Trajectory also exports as ATIF, so the data stays yours to use in evals or fine-tuning.

## How it works

1. **Capture.** Record what each signed-in user does in the browser as a Trajectory.
2. **Submit.** Send evidence from your server, such as agent transcripts.
3. **Read.** Get back what Learning found: Workflows, Insights, Skills, the Project Graph and Trajectories.

## Quickstart

You need a Project API key, which comes with [early access](https://go.copilotkit.ai/learning-early-access-signup).

```sh
npm install learning-sdk    # TypeScript: server SDK, browser capture, ATIF codec
pip install learning-sdk    # Python: server SDK, sync and async
```

Identity never comes from the browser. Your server mints a capture token for the user of its verified session, and the browser connects with it.

**1. Create the SDK on your server.** A Project API key is all it needs.

```ts
import { createLearningSdk } from "learning-sdk";

export const learning = createLearningSdk({ apiKey: process.env.LEARNING_API_KEY! });
```

**2. Add a token route.** It takes the browser's previous token, if any, so that a reconnect continues the same Trajectory.

```ts
// app/api/learning-token/route.ts
export async function POST(request: Request) {
  const session = await auth();
  if (!session) return new Response(null, { status: 401 });
  const { token } = await learning.capture.createToken({
    userId: session.user.id,
    resume: (await request.text()) || undefined,
  });
  return new Response(token, { headers: { "cache-control": "no-store" } });
}
```

**3. Capture in the browser.** Create it once, in your root layout. It connects at once and sends every event as you log it.

```ts
import { createCapture } from "learning-sdk/browser";

const capture = createCapture({
  token: (previous) =>
    fetch("/api/learning-token", { method: "POST", body: previous ?? "" }).then((r) => r.text()),
  onError: (error) => console.warn(error.code),
});

// After the product confirms the action:
capture.log("reservation.changed", { change: "seat" });
```

There is nothing to close. When the user leaves, the Trajectory closes on its own. Call `capture.end()` only to close it sooner.

### Framework apps

Install [`@learning-sdk/react`](packages/react), [`@learning-sdk/vue`](packages/vue),
or [`@learning-sdk/angular`](packages/angular). Use the same server token route as
above. Pass the app's current user to `captureWhen` to record pages, navigation,
and control activations. Use the framework logger to add custom events to the
same Trajectory.

## Read what Learning found

Every list is one page when awaited, and every item on every page with `for await`.

```ts
const page = await learning.workflows.list({ limit: 20 });
console.log(page.items, page.nextCursor);

for await (const insight of learning.insights.list({ workflowId: "checkout" })) {
  console.log(insight.finding);
}

const metrics = await learning.workflows.getMetrics("checkout", { start: "2026-01-01", bucket: "day" });
const skill = await learning.skills.get("checkout");
const atif = await learning.trajectories.getAtif(trajectoryId);
```

## Submit evidence and erase a user

```ts
const receipt = await learning.evidence.submit({
  sourceId: "support-agent",
  batchId: crypto.randomUUID(), // keep it to retry with the same content
  trajectoryId,
  userId: session.user.id,
  format: "claude-code",
  content: redactedJsonl,
});

await learning.users.erase(session.user.id);
```

## Packages

| Package | Use it for |
| --- | --- |
| [`learning-sdk`](packages/learning-sdk) | Everything. The root entry is the server SDK and the ATIF codec. `learning-sdk/browser` is the browser capture. |
| [`@learning-sdk/server`](packages/server) | Only the server SDK. |
| [`@learning-sdk/browser`](packages/browser) | Only the browser capture (under 5 KB gzipped). |
| [`@learning-sdk/react`](packages/react), [`vue`](packages/vue), [`angular`](packages/angular) | Automatic capture in framework apps. |
| [`@learning-sdk/atif`](packages/atif) | Only the ATIF v1.8 codec. |
| [`@learning-sdk/core`](packages/core) | `LearningError` and the page types the others share. |
| [`learning-sdk` on PyPI](python) | The server SDK for Python, sync and async. |

## Documentation

There is no documentation site yet. Until there is, the reference lives in this repository:

- [Reference](docs/REFERENCE.md): every method, the configuration options, how capture behaves, and ATIF
- [Error codes](docs/ERROR-CODES.md)
- [Server contract](docs/SERVER-CONTRACT.md)
- [Python SDK](python/README.md)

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
