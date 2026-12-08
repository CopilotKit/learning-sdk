import { LearningProvider, useLearningLog } from "@learning-sdk/react";
import { createElement as h, StrictMode, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";

function Contacts({ currentUser }: { currentUser?: string }) {
  useLayoutEffect(() => {
    if (currentUser === "bob") history.replaceState(null, "", "/bob");
  }, [currentUser]);
  const log = useLearningLog();
  return h(
    "button",
    {
      type: "button",
      onClick: () => {
        history.pushState(null, "", "/contacts/new?private=1");
        log("contact.created", { source: "editor" });
      },
    },
    "New contact",
  );
}

function App() {
  const [user, setUser] = useState<{ id: string } | null>(null);
  return h(
    "main",
    null,
    h("button", { type: "button", onClick: () => setUser({ id: "alice" }) }, "Sign in"),
    h("button", { type: "button", onClick: () => setUser({ id: "alice" }) }, "Refresh user"),
    h("button", { type: "button", onClick: () => setUser(null) }, "Sign out"),
    h("button", { type: "button", onClick: () => setUser({ id: "bob" }) }, "Switch account"),
    h(
      LearningProvider,
      { key: user?.id, captureWhen: user },
      h(Contacts, { currentUser: user?.id }),
    ),
  );
}

createRoot(document.body.appendChild(document.createElement("div"))).render(
  h(StrictMode, null, h(App)),
);
