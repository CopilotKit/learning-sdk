# learning-sdk

The Learning SDK for TypeScript. Capture what users do in the browser, send agent transcripts from your server, and read back Workflows, Insights, Skills, the Project Graph and Trajectories.

- `learning-sdk`: the server SDK (`createLearningSdk`) and the ATIF codec.
- `learning-sdk/browser`: the browser capture (`createCapture`).

```sh
npm install learning-sdk
```

See the [quickstart](https://github.com/CopilotKit/learning-sdk#quickstart) to set it up.

Every failure is one `LearningError` with a typed `code`. See [Error codes](https://github.com/CopilotKit/learning-sdk/blob/main/docs/ERROR-CODES.md).

## Methods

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

## Configuration

| Option | Default | Meaning |
| --- | --- | --- |
| `apiKey` | | A Project API key. The SDK looks up its organization and Project once. |
| `accessToken` | | Instead of `apiKey`: a token for an Intelligence account, or a function that returns one. Needs `organizationId` and `projectId`. Cannot mint capture tokens. |
| `organizationId`, `projectId` | looked up | The Project. Optional with `apiKey`. |
| `apiUrl` | `https://api.intelligence.copilotkit.ai` | Self-hosted Intelligence. |
| `wsUrl` | `wss://realtime.intelligence.copilotkit.ai` | Self-hosted realtime gateway. Set it with `apiUrl`. |
| `timeoutMs` | `15000` | Per request. |
| `fetch` | `globalThis.fetch` | |

## How capture behaves

- `log()` never throws. It returns `false` for an invalid event, and reports why to `onError`.
- While the connection is down, events wait in an outbox of up to 100 events or 256 KiB. Past that, the oldest are dropped and `onError` gets `EVENTS_DROPPED` once.
- The capture reconnects on its own, without limit, after 1, 2, 4, 8 and then 10 seconds. Each reconnect calls your token function with the previous token.
- When a Trajectory has closed, your server's `createToken({ resume })` starts a new one, and the capture continues there.
- A string token connects once. Use it only for a short-lived page; a reconnect then fails with `TOKEN_EXPIRED`.

## ATIF

```ts
import { exportAtif, ingestAtif } from "learning-sdk";
```

`ingestAtif` and `exportAtif` read and write ATIF v1.8 documents, bundles and archives. Invalid input raises `INVALID_ATIF`.
