# @learning-sdk/browser

The browser capture of the Learning SDK. It connects with a capture token from your server and sends each event as you log it. `learning-sdk/browser` re-exports it.

```ts
import { createCapture } from "@learning-sdk/browser";

const capture = createCapture({
  token: (previous) =>
    fetch("/api/learning-token", { method: "POST", body: previous ?? "" }).then((r) => r.text()),
});
capture.log("reservation.changed", { change: "seat" });
```

See the [quickstart](https://github.com/CopilotKit/learning-sdk#readme).
