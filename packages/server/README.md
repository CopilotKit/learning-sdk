# @learning-sdk/server

The server half of the Learning SDK: `createLearningSdk`, for capture tokens, evidence, sources, erasure, and reading Workflows, Insights, Skills, the Project Graph and Trajectories. The `learning-sdk` package re-exports it.

```ts
import { createLearningSdk } from "@learning-sdk/server";

const learning = createLearningSdk({ apiKey: process.env.LEARNING_API_KEY! });
const { token } = await learning.capture.createToken({ userId: session.user.id });
```

See the [quickstart](https://github.com/CopilotKit/learning-sdk#readme).
