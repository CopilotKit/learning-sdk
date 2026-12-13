# @learning-sdk/angular

Capture an authenticated user's Trajectory in a Angular app. Add a
[server token route](https://github.com/CopilotKit/learning-sdk#quickstart-capture-in-the-browser).
The default endpoint is `POST /api/learning-token`.

```sh
npm install @learning-sdk/angular
```

```ts
import { inject, type ApplicationConfig } from "@angular/core";
import { provideLearning } from "@learning-sdk/angular";

export const appConfig: ApplicationConfig = {
  providers: [provideLearning(() => ({ captureWhen: inject(AuthService).user }))],
};
```

A truthy `captureWhen` value enables capture. A falsy value stops it.
If users can switch accounts, let capture stop before starting the next session.
The server gets the user's identity from the verified auth session.

Get a custom-event logger through Angular dependency injection.

```ts
import { injectLearningLog } from "@learning-sdk/angular";

private readonly log = injectLearningLog();
```

Call the logger in a handler. For example, `log("export.requested", { format: "csv" })`
adds a custom event to the same Trajectory as the automatic browser events.

See the [framework capture guide](https://github.com/CopilotKit/learning-sdk/blob/main/docs/plans/framework-browser-capture-design.md)
for lifecycle details, typed events, and custom options.
