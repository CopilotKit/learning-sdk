import { LearningProvider, useLearningLog } from "@learning-sdk/react";
import { useLearningLog as getVueLog, provideLearning } from "@learning-sdk/vue";
import { createElement } from "react";
import { renderToString as renderReact } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { createSSRApp, defineComponent, h } from "vue";
import { renderToString as renderVue } from "vue/server-renderer";

afterEach(() => vi.unstubAllGlobals());

function Contents() {
  const log = useLearningLog();
  expect(log("server.attempt")).toBe(false);
  return createElement("p", null, "Contacts");
}

it("renders React on the server without connecting when the user is already known", () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const html = renderReact(
    createElement(LearningProvider, { captureWhen: { id: "alice" } }, createElement(Contents)),
  );
  expect(html).toBe("<p>Contacts</p>");
  expect(fetch).not.toHaveBeenCalled();
});

it("provides the Vue logger during SSR and defers observing auth until mount", async () => {
  const captureWhen = vi.fn(() => ({ id: "alice" }));
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const Contents = defineComponent({
    setup() {
      expect(getVueLog()("server.attempt")).toBe(false);
      return () => h("p", "Contacts");
    },
  });
  const app = createSSRApp({
    setup() {
      provideLearning({ captureWhen });
      return () => h(Contents);
    },
  });
  expect(await renderVue(app)).toBe("<p>Contacts</p>");
  expect(captureWhen).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});
