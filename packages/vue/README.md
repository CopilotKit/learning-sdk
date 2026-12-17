# @learning-sdk/vue

Capture an authenticated user's Trajectory in a Vue app. Add a
[server token route](https://github.com/CopilotKit/learning-sdk#quickstart-capture-in-the-browser).
The default endpoint is `POST /api/learning-token`.

```sh
npm install @learning-sdk/vue
```

```vue
<script setup lang="ts">
import { provideLearning } from "@learning-sdk/vue";

const auth = useAuthStore();
provideLearning({ captureWhen: () => auth.user });
</script>

<template><RouterView /></template>
```

A truthy `captureWhen` value enables capture. A falsy value stops it.
If users can switch accounts, let capture stop before starting the next session.
The server gets the user's identity from the verified auth session.

Get a custom-event logger through Vue provide/inject.

```ts
import { useLearningLog } from "@learning-sdk/vue";

const log = useLearningLog();
```

Call the logger in a handler. For example, `log("export.requested", { format: "csv" })`
adds a custom event to the same Trajectory as the automatic browser events.

See the [framework capture guide](https://github.com/CopilotKit/learning-sdk/blob/main/docs/plans/framework-browser-capture-design.md)
for lifecycle details, typed events, and custom options.
