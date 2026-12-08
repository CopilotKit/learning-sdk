import type { LearningLogger as AngularLogger } from "@learning-sdk/angular";
import type { LearningLogger as ReactLogger } from "@learning-sdk/react";
import type { LearningLogger as VueLogger } from "@learning-sdk/vue";

interface Events {
  "contact.created": { source: "editor" | "import" };
  "tour.dismissed": undefined;
}

export function testLogger(
  logger: ReactLogger<Events> | VueLogger<Events> | AngularLogger<Events>,
) {
  logger("contact.created", { source: "editor" });
  logger("tour.dismissed");
  logger.forSession()("contact.created", { source: "import" });

  // @ts-expect-error Event names must come from the map.
  logger("contact.create", { source: "editor" });
  // @ts-expect-error The contact event requires a payload.
  logger("contact.created");
  // @ts-expect-error The dismissal takes no payload.
  logger("tour.dismissed", {});
  // @ts-expect-error The bound logger retains the event's payload type.
  logger.forSession()("contact.created", { source: "other" });
}
