import { createTrajectoryCollector, type TrajectoryEvent } from "@copilotkit/learning";

function pathname(value: unknown, target: Window): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    return new URL(value, target.location.href).pathname;
  } catch {
    return undefined;
  }
}

/** Keep a strict payload allowlist before handing any automatic event to app code. */
export function collect(target: Window, send: (name: string, value: unknown) => void) {
  const project = (event: TrajectoryEvent): TrajectoryEvent | null => {
    const { name, value } = event;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    if (name === "page") {
      const path = pathname(value.route, target);
      if (path) return { ...event, value: { pathname: path } };
    } else if (name === "navigation") {
      const from = pathname(value.from, target);
      const to = pathname(value.to, target);
      if (from && to && from !== to) return { ...event, value: { from, to } };
    } else if (
      name === "click" &&
      value.target &&
      typeof value.target === "object" &&
      !Array.isArray(value.target)
    ) {
      const { tag, role, action, label, input } = value.target;
      return {
        ...event,
        value: {
          target: {
            tag: tag ?? null,
            role: role ?? null,
            action: typeof action === "string" && action.length <= 200 ? action : null,
            label: label ?? null,
            input: input ?? null,
          },
        },
      };
    }
    return null;
  };
  const collector = createTrajectoryCollector({
    capture: { clicks: true, navigation: true, inputs: false, network: false, errors: false },
    beforeSend: project,
    send: ({ name, value }) => send(name, value),
  });
  collector.start();
  return () => collector.stop();
}
