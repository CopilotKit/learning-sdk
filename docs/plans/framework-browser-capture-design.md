# Authenticated browser capture for React, Vue, and Angular

Framework integration and recording contract

Install the package for your framework and tell it when your app knows the user. Once the server confirms that user, Learning records the initial page, navigation, and control activations in a Trajectory. A developer can get a useful recording without instrumenting a single button.

## What the developer writes

Install Learning once at the app root. The provider supplies Learning features to descendants. Its optional `captureWhen` setting controls automatic recording and defaults to inactive. Pass the current user directly to that setting. Each adapter reads the supplied value and applies JavaScript truthiness locally. A user object enables capture. A falsy value such as `null` or `undefined` keeps it idle or stops an active recording. The adapter compares only the resulting boolean, so a refreshed user object keeps the same recording. Publish the user only after the server session for that user is ready. The server identifies the person from its verified session and issues the capture token.

### React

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

The `captureWhen` prop accepts `unknown`. Mount this provider once inside the auth provider and above route changes. It renders its children immediately and makes the session's logger available through context. The package marks it as a client component. Recording starts after commit. React's development setup–cleanup–setup cycle must produce one token request and one initial page event. [React effect lifecycle](https://react.dev/reference/react/useEffect)

### Vue

```vue
<script setup lang="ts">
import { provideLearning } from "@learning-sdk/vue";

const auth = useAuthStore();
provideLearning({ captureWhen: () => auth.user });
</script>

<template><RouterView /></template>
```

Call the composable in the root component. It provides the logger to descendants during setup. For `captureWhen`, pass a ref or getter of any value. The composable watches it on mount and disposes the watcher with the component. Passing a getter keeps Pinia store updates reactive. [Vue composition lifecycle](https://vuejs.org/api/composition-api-lifecycle.html)

### Angular

```ts
import { inject, type ApplicationConfig } from "@angular/core";
import { provideLearning } from "@learning-sdk/angular";

export const appConfig: ApplicationConfig = {
  providers: [
    provideLearning(() => ({ captureWhen: inject(AuthService).user })),
  ],
};
```

The options factory runs once in an injection context. Its `captureWhen` setting accepts the auth service's user signal, such as `Signal<User | null>`, and tracks its value in the browser. The provider installs an app-scoped effect in the browser and disposes it on app destruction. Bootstrap can finish while auth and capture connect. [Angular app initializers](https://angular.dev/api/core/provideAppInitializer) · [Angular effects](https://angular.dev/guide/signals/effect)

The supported framework versions are React 19, Vue 3.5, and Angular 22. Each package takes its framework as a peer dependency. The router and auth provider are app choices.

## One server route for all three

The default token endpoint is `POST /api/learning-token`. Install the server SDK on the host backend and configure it with the Project API key. The client sends same-origin credentials and, on resume, the previous capture token. The server takes the user ID from its verified session on every request.

```ts
import { createLearningSdk } from "@learning-sdk/server";

const learning = createLearningSdk({ apiKey: process.env.LEARNING_API_KEY! });

export async function POST(request: Request) {
  const session = await getVerifiedSession(request); // Host app auth
  if (!session) return new Response(null, { status: 401 });
  const { token } = await learning.capture.createToken({
    userId: session.user.id,
    resume: (await request.text()) || undefined,
  });
  return new Response(token, { headers: { "Cache-Control": "no-store" } });
}
```

The signed token, user binding, and server choice of Trajectory already exist. A host with a different route can pass `tokenEndpoint` as a React prop or in the Vue or Angular options object. [Current quickstart](../../README.md#quickstart-capture-in-the-browser) · [Server contract](../SERVER-CONTRACT.md#capture)

## What appears in the recording

| User action | Automatic evidence |
| --- | --- |
| Opens the contacts list after signing in | `page` with pathname `/contacts` |
| Activates “New contact” | `click` with the control's role or tag and its action name or short control label |
| The app navigates to the editor | `navigation` with the previous and next pathnames |
| Activates “Save” using the keyboard | `click` with the control label and keyboard activation |

The click on Save records an attempt. The app can add the outcome to that same Trajectory when its save operation succeeds.

Reuse the framework-independent `createTrajectoryCollector` from `@copilotkit/learning`. It already observes history navigation and both keyboard and pointer activation. Configure it explicitly for pages, navigation, and clicks. Project each event onto the fields above **before** it enters the browser outbox. Its current defaults can include full URLs, DOM attributes, and form values. The proposed preset keeps pathnames, which can contain customer IDs, and short control labels, which can contain app data. Support the collector's existing `data-copilotkit-ignore` subtree exclusion for interactions and a shared optional `beforeSend` to mask paths, remove labels, or drop events. [Collector source](https://github.com/CopilotKit/CopilotKit/blob/09cf47d17512eb3f6ffee5e998cd91afc914ddd1/packages/learning/src/trajectory-collector.ts)

## Custom events

Get a logger once in a component. Call it from an interaction handler or a product operation. All three flavors use `log(name, properties?)`. The active capture supplies the timestamp, sequence, and Trajectory association for both automatic and custom events.

### React hook

```tsx
import { useLearningLog } from "@learning-sdk/react";

function ExportButton() {
  const log = useLearningLog();
  function exportCsv() {
    log("export.requested", { format: "csv" });
    startCsvExport();
  }
  return <button onClick={exportCsv}>Export CSV</button>;
}
```

### Vue composable

```vue
<script setup lang="ts">
import { useLearningLog } from "@learning-sdk/vue";

const log = useLearningLog();
function exportCsv() {
  log("export.requested", { format: "csv" });
  startCsvExport();
}
</script>

<template><button @click="exportCsv">Export CSV</button></template>
```

### Angular injection

```ts
import { Component } from "@angular/core";
import { injectLearningLog } from "@learning-sdk/angular";

@Component({ template: '<button (click)="exportCsv()">Export CSV</button>' })
export class ExportButton {
  private readonly log = injectLearningLog();

  exportCsv() {
    this.log("export.requested", { format: "csv" });
    startCsvExport();
  }
}
```

Call the accessor during React render, Vue setup, or Angular injection. The returned function is stable for the consumer's lifetime. A direct call records against the session active at call time. It returns synchronously. `true` means the SDK accepted the event locally. `false` means capture is inactive, the filter dropped it, or validation failed. Callers can ignore the return value. An inactive or missing provider gives a no-op logger, with a development diagnostic for a missing provider.

**Outcomes after an async operation.** Take a session-bound logger at the start of the action when a result might arrive after logout. This helper is the same in all three flavors.

```ts
const logSave = log.forSession();
await contacts.save(draft);
logSave("contact.created", { source: "editor" });
```

`forSession()` returns a plain log function tied to the current recording in this tab. A reconnect for the same user keeps it usable. Clearing the known user or disposing the capture scope invalidates it permanently, so a late response from A's save cannot become B's event. Obtaining it while inactive yields a no-op.

**Optional TypeScript events.** Apps can share one event map across features and pass it as the type argument to either accessor. Untyped usage requires only an event name and an optional JSON value.

```ts
type ProductEvents = {
  "export.requested": { format: "csv" | "pdf" };
  "contact.created": { source: "editor" | "import" };
  "tour.dismissed": undefined;
};

const log = useLearningLog<ProductEvents>(); // React or Vue
log("export.requested", { format: "csv" });
log("tour.dismissed");
```

Angular uses `injectLearningLog<ProductEvents>()`. A typed logger accepts only keys from the map, requires the declared properties, and accepts a name alone for payload-free events. A session-bound logger retains the same type. Both paths apply the shared `beforeSend` filter before the existing browser event validation and outbox. The browser SDK reserves a top-level `seq` property for ordering. [Browser event contract](../../packages/browser/src/event.ts)

## How long a Trajectory lasts

A recording follows the stretch of time the app knows the user in one tab. The server can resume an open Trajectory or issue a new one.

| Transition | What capture does |
| --- | --- |
| Server render, or initially falsy | Stay idle. Make zero token requests, attach zero observers, and return false from custom logging. |
| Initially truthy, or falsy → truthy | Request a token from the app server. After the first successful join, attach the collector and record the initial page. |
| Still truthy | Keep recording through rerenders, SPA navigation, and credential refresh. |
| Truthy → falsy | Immediately stop observing, invalidate the old logger's bound callbacks, and clear resume state. Best-effort finish on the existing socket. Discard events that would require reconnecting. The next truthy value starts fresh. |
| Reconnect | Use the bounded in-memory outbox and exchange the prior token. Compare the user binding in the returned grant to the previous one before attaching a queue. If it changed, discard the old queue and begin a fresh capture for the newly verified user. |
| Reload in the same tab | Keep the last signed token in tab-scoped session storage for the endpoint. When the app knows the user again, offer it to the server as a resume token. The server checks the signature, user binding, age, and Trajectory status. Pending events stay in memory. |
| Second tab or tab close | A second tab starts a separate recording. Guard copied session storage with an exclusive lock on an SDK-generated nonce. If ownership is uncertain, start fresh. On close, use the browser SDK's best-effort flush and server idle close. |

**Direct account switches.** Replacing one truthy user with another leaves capture enabled. Apps with an account switcher should clear the known user while switching, or dispose and recreate the capture scope on the switch. The adapter must observe that boundary even when the framework batches UI updates. For example, a React app that switches directly between two populated users can key the provider by its existing user ID. On scope replacement, clear the old resume state and close the old capture before starting the next one.

Only an observed end to a recording clears its resume token. On a new page the SDK can therefore wait through loading and resume when auth resolves. If the same person signed out and back in entirely outside the running app, the server may accept a still-open Trajectory for that person. The SDK promises continuity of observed activity, independent of how the host models individual logins. [Browser page sessions](https://developer.mozilla.org/en-US/docs/Web/API/Window/sessionStorage) · [Web Locks](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API)

## What needs to change in the SDK

Keep the shared controller and collector in a separate browser entry point loaded by the flavors. The standalone browser entry can keep its current dependencies and size budget. The controller feeds accepted events to `createCapture`, which already owns sequencing, buffering, acknowledgements, and reconnects.

The controller needs an internal join/close notification, cancellation for obsolete token requests, and a way to stop reconnects immediately at an identity boundary. Today's `end()` is a best-effort drain, and today's token callback converts all exceptions to retryable network errors. Preserve terminal token failures in the new integration. A 401 or 403 detaches the collector and waits for the next known-user transition or a fresh capture scope. Retry network failures and temporary server errors through the existing backoff. Discard late token results from an obsolete session before caching or opening a socket. Report terminal failures and dropped events through an optional `onError` without interrupting the host UI. [Browser capture implementation](../../packages/browser/src/capture.ts)

## Acceptance example

Run the contacts flow above in a small app for each target framework. Read the stored events with the server SDK and compare their names, order, fields, and Trajectory IDs. Also verify that an anonymous render makes zero token requests, hydration or a development remount emits one initial page, and a same-tab reload resumes the ID. Pass a nullable user directly in each framework. Verify that `null → user` starts once, a fresh object for the same user preserves the Trajectory ID, and `user → undefined` stops capture. Exercise a subsequent sign-in and a direct account switch that replaces the capture scope. Switch during an outstanding token request and while events are queued offline. B's stored Trajectory must contain only B's activity. Check a duplicated tab, a sealed Trajectory, a 401, and a field marked private. Use each flavor's logger to put a custom event directly after the automatic click in the same Trajectory. Verify the name and payload, rejection before sign-in, filtering, and a late save after an account switch. Type-check examples with a misspelled event name, a missing required payload, and a payload-free event. The framework browser tests use a gateway fixture to acknowledge writes and the server SDK to read them back.
