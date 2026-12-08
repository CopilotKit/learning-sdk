<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/learning-logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset=".github/assets/learning-logo-light.svg">
    <img src=".github/assets/learning-logo-light.svg" alt="Learning" width="340">
  </picture>
</p>

<h1 align="center">Learning SDK</h1>

<p align="center">
  Capture what your users do, submit evidence from your server,<br>
  and read what CopilotKit Learning finds.
</p>

<p align="center">
  <a href="#quickstart">Quickstart</a> ·
  <a href="#packages">Packages</a> ·
  <a href="python/README.md">Python</a> ·
  <a href="docs/ERROR-CODES.md">Error codes</a> ·
  <a href="docs/SERVER-CONTRACT.md">Server contract</a>
</p>

---

The Learning SDK connects your product to CopilotKit Learning in three steps:

1. **Capture.** Record what each signed-in user does in the browser as a Trajectory.
2. **Submit.** Send evidence from your server, such as agent transcripts.
3. **Read.** Get back what Learning found: Workflows, Insights, Skills, the Project Graph and Trajectories.

## Install

```sh
npm install learning-sdk    # TypeScript: server SDK, browser capture, ATIF codec
pip install learning-sdk    # Python: server SDK, sync and async
```

## Quickstart

Identity never comes from the browser. Your server mints a capture token for the user of its verified session, and the browser connects with it.

**1. Create the SDK on your server.** With managed Intelligence, a Project API key is all it needs.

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

## Reference

Every failure is one `LearningError` with a typed `code`. See [Error codes](docs/ERROR-CODES.md).

### Methods

| Group | Methods |
| --- | --- |
| `capture` | `createToken` |
| `evidence` | `submit`, `listRevisions`, `getRevision`, `listRanges`, `listEvents`, `getEvent` |
| `sources` | `list`, `get`, `setAccess` |
| `users` | `erase` |
| `workflows` | `list`, `get`, `listOccurrences`, `listCitations`, `getMetrics` |
| `insights` | `list` |
| `skills` | `get`, `getCheckpoint` |
| `graph` | `list` |
| `trajectories` | `list`, `get`, `listEvents`, `getAtif` |

### Configuration

| Option | Default | Meaning |
| --- | --- | --- |
| `apiKey` | | A Project API key. The SDK looks up its organization and Project once. |
| `accessToken` | | Instead of `apiKey`: a token for an Intelligence account, or a function that returns one. Needs `organizationId` and `projectId`. Cannot mint capture tokens. |
| `organizationId`, `projectId` | looked up | The Project. Optional with `apiKey`. |
| `apiUrl` | `https://api.intelligence.copilotkit.ai` | Self-hosted Intelligence. |
| `wsUrl` | `wss://realtime.intelligence.copilotkit.ai` | Self-hosted realtime gateway. Set it with `apiUrl`. |
| `timeoutMs` | `15000` | Per request. |
| `fetch` | `globalThis.fetch` | |

### How capture behaves


- `log()` never throws. It returns `false` for an invalid event, and reports why to `onError`.
- While the connection is down, events wait in an outbox of up to 100 events or 256 KiB. Past that, the oldest are dropped and `onError` gets `EVENTS_DROPPED` once.
- The capture reconnects on its own, without limit, after 1, 2, 4, 8 and then 10 seconds. Each reconnect calls your token function with the previous token.
- When a Trajectory has closed, your server's `createToken({ resume })` starts a new one, and the capture continues there.
- A string token connects once. Use it only for a short-lived page; a reconnect then fails with `TOKEN_EXPIRED`.

### ATIF

```ts
import { exportAtif, ingestAtif } from "learning-sdk";
```

`ingestAtif` and `exportAtif` read and write ATIF v1.8 documents, bundles and archives. Invalid input raises `INVALID_ATIF`.

## Documentation

- [Python SDK](python/README.md)
- [Error codes](docs/ERROR-CODES.md)
- [Server contract](docs/SERVER-CONTRACT.md)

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
