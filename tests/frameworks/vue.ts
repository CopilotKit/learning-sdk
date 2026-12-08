import { useLearningLog as getLog, provideLearning } from "@learning-sdk/vue";
import { createApp, defineComponent, h, shallowRef } from "vue";

const Contacts = defineComponent({
  setup() {
    const log = getLog();
    return () =>
      h(
        "button",
        {
          onClick() {
            history.pushState(null, "", "/contacts/new?private=1");
            log("contact.created", { source: "editor" });
          },
        },
        "New contact",
      );
  },
});

createApp({
  setup() {
    const user = shallowRef<object | null>(null);
    provideLearning({ captureWhen: user });
    return () =>
      h("main", [
        h(
          "button",
          {
            onClick: () => {
              user.value = {};
            },
          },
          "Sign in",
        ),
        h(
          "button",
          {
            onClick: () => {
              user.value = {};
            },
          },
          "Refresh user",
        ),
        h(
          "button",
          {
            onClick: () => {
              user.value = null;
            },
          },
          "Sign out",
        ),
        h(Contacts),
      ]);
  },
}).mount(document.body.appendChild(document.createElement("div")));
