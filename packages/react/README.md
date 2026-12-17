# @learning-sdk/react

Capture an authenticated user's Trajectory in a React app. Add a
[server token route](https://github.com/CopilotKit/learning-sdk#quickstart-capture-in-the-browser).
The default endpoint is `POST /api/learning-token`.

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

A truthy `captureWhen` value enables capture. A falsy value stops it.
The key starts a fresh capture when the account changes.
The server gets the user's identity from the verified auth session.

Get a custom-event logger through the React context.

```ts
import { useLearningLog } from "@learning-sdk/react";

const log = useLearningLog();
```

Call the logger in a handler. For example, `log("export.requested", { format: "csv" })`
adds a custom event to the same Trajectory as the automatic browser events.

See the [framework capture guide](https://github.com/CopilotKit/learning-sdk/blob/main/docs/plans/framework-browser-capture-design.md)
for lifecycle details, typed events, and custom options.
