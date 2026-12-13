# @learning-sdk/server

Use `createLearningSdk` on your server to capture activity, submit evidence, review Workflows and Evals, and publish Skills. The `learning-sdk` package re-exports it.

```ts
import { createLearningSdk } from "@learning-sdk/server";

const learning = createLearningSdk({ apiKey: process.env.LEARNING_API_KEY! });
const { token } = await learning.capture.createToken({ userId: session.user.id });
```

A Project key can fetch a published ZIP with `learning.runtime.downloadSkillBundle(destinationId)`. Use an authorized account token for edits and publication. Keep drafts separate from what your agent runs.

See the [server contract](https://github.com/CopilotKit/learning-sdk/blob/main/docs/SERVER-CONTRACT.md) and [quickstart](https://github.com/CopilotKit/learning-sdk#readme).
