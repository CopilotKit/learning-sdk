import { LearningError } from "@learning-sdk/core";
import { readBoundedBytes } from "@learning-sdk/core/internal";
import { collect } from "./auto-collector.js";
import { clearTabResume, tabResume } from "./auto-resume.js";
import { createManagedCapture } from "./capture.js";

export interface LearningEvent {
  readonly name: string;
  readonly value?: unknown;
}

export interface LearningOptions {
  /** Same-origin route. Defaults to /api/learning-token. */
  tokenEndpoint?: string;
  /** Return the event to keep, or null to drop it. Runs for automatic and custom events. */
  beforeSend?: (event: LearningEvent) => LearningEvent | null;
  onError?: (error: LearningError) => void;
}

type EventArgs<Events extends object> = {
  [Name in Extract<keyof Events, string>]-?: [Events[Name]] extends [undefined]
    ? [name: Name]
    : [name: Name, properties: Events[Name]];
}[Extract<keyof Events, string>];

export type LearningLog<Events extends object = Record<string, unknown>> = (
  ...args: string extends keyof Events ? [name: string, properties?: unknown] : EventArgs<Events>
) => boolean;

export type LearningLogger<Events extends object = Record<string, unknown>> =
  LearningLog<Events> & {
    forSession(): LearningLog<Events>;
  };

export const inactiveLogger: LearningLogger = Object.assign(() => false, {
  forSession: () => () => false,
});

let warnedMissingProvider = false;

export function missingLearningLogger(): LearningLogger {
  if (
    !warnedMissingProvider &&
    typeof window !== "undefined" &&
    typeof process !== "undefined" &&
    process.env.NODE_ENV === "development"
  ) {
    warnedMissingProvider = true;
    console.warn("Learning logging needs a Learning provider.");
  }
  return inactiveLogger;
}

type Recording = {
  lifetime: AbortController;
  capture?: ReturnType<typeof createManagedCapture>;
  stopCollecting?: () => void;
  epoch?: object;
};

const owners = new WeakMap<Window, object>();
const defaultEndpoint = "/api/learning-token";

export function createLearningController(options: () => LearningOptions) {
  let target: Window | undefined;
  let enabled = false;
  let pageHidden = false;
  let recording: Recording | undefined;
  let resumeEndpoint: string | undefined;
  let scheduled = false;
  const owner = {};

  function report(error: LearningError) {
    try {
      options().onError?.(error);
    } catch {
      // Diagnostics must not affect the application.
    }
  }

  function stopCollecting(current: Recording) {
    current.epoch = undefined;
    current.stopCollecting?.();
    current.stopCollecting = undefined;
  }

  function stop(preserveResume = false) {
    const current = recording;
    if (!preserveResume && target && resumeEndpoint !== undefined) {
      clearTabResume(target, resumeEndpoint);
      resumeEndpoint = undefined;
    }
    if (!current) return;
    recording = undefined;
    stopCollecting(current);
    if (preserveResume) current.capture?.suspend();
    else current.capture?.end();
    current.lifetime.abort();
  }

  async function start(browser: Window) {
    let endpoint: string;
    try {
      const url = new URL(options().tokenEndpoint ?? defaultEndpoint, browser.location.origin);
      if (url.origin !== browser.location.origin || url.username || url.password) throw new Error();
      url.hash = "";
      endpoint = url.href;
    } catch {
      report(
        new LearningError("INVALID_CONFIG", { detail: "tokenEndpoint must be a same-origin URL." }),
      );
      return;
    }
    const current: Recording = { lifetime: new AbortController() };
    resumeEndpoint = endpoint;
    recording = current;
    const resume = await tabResume(browser, endpoint, current.lifetime.signal).catch(() => {
      if (recording === current) {
        stop();
        report(
          new LearningError("INVALID_CONFIG", {
            detail: "Learning capture needs a secure browser context.",
          }),
        );
      }
      return undefined;
    });
    if (!resume || recording !== current) return;
    current.capture = createManagedCapture({
      async token(previous, signal) {
        const response = await fetch(endpoint, {
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
          redirect: "error",
          body: previous ?? resume.token ?? "",
          signal,
        });
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          const status = response.status;
          if (status === 401 || status === 403) {
            throw new LearningError(status === 401 ? "UNAUTHORIZED" : "FORBIDDEN", { status });
          }
          const retryable = status >= 500 || status === 408 || status === 429;
          throw new LearningError(retryable ? "SERVER_ERROR" : "INVALID_CONFIG", {
            retryable,
            status,
          });
        }
        return new TextDecoder().decode(await readBoundedBytes(response, 8192, signal));
      },
      onJoined(token) {
        if (recording !== current) return;
        resume.save(token);
        if (!current.epoch) {
          current.epoch = {};
          const stop = collect(browser, (name, value) => {
            if (recording === current) send(name, value);
          });
          if (current.epoch) current.stopCollecting = stop;
          else stop();
        }
      },
      onUserChanged() {
        stopCollecting(current);
      },
      onClosed(error) {
        stopCollecting(current);
        current.lifetime.abort();
        if (error?.code === "UNAUTHORIZED" || error?.code === "FORBIDDEN") resume.clear();
      },
      onError: report,
    });
  }

  function scheduleStart() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (!enabled || pageHidden || recording || !target) return;
      if (owners.has(target) && owners.get(target) !== owner) {
        report(
          new LearningError("INVALID_CONFIG", {
            detail: "Mount one Learning provider per document.",
          }),
        );
        return;
      }
      owners.set(target, owner);
      void start(target).catch(() => {
        stop();
        report(
          new LearningError("INVALID_CONFIG", {
            detail: "Learning could not initialize browser capture.",
          }),
        );
      });
    });
  }

  function pagehide() {
    pageHidden = true;
    stop(true);
  }

  function pageshow() {
    pageHidden = false;
    if (enabled) scheduleStart();
  }

  function send(name: string, value?: unknown): boolean {
    const current = recording;
    const epoch = current?.epoch;
    if (!epoch) return false;
    let event: LearningEvent | null;
    try {
      const filter = options().beforeSend;
      event = filter ? filter({ name, value }) : { name, value };
    } catch {
      report(new LearningError("INVALID_ARGUMENT", { detail: "The beforeSend callback failed." }));
      return false;
    }
    return (
      event != null &&
      recording === current &&
      current.epoch === epoch &&
      (current.capture?.log(event.name, event.value) ?? false)
    );
  }

  const log: LearningLogger = Object.assign(send, {
    forSession() {
      const epoch = recording?.epoch;
      if (!epoch) return inactiveLogger;
      return (name: string, value?: unknown) => recording?.epoch === epoch && send(name, value);
    },
  });

  return {
    log,
    setEnabled(next: boolean) {
      if (enabled === next) return;
      enabled = next;
      if (!enabled) {
        stop();
        if (target && owners.get(target) === owner) owners.delete(target);
        return;
      }
      if (!target && typeof window !== "undefined") {
        target = window;
        target.addEventListener("pagehide", pagehide);
        target.addEventListener("pageshow", pageshow);
      }
      scheduleStart();
    },
    dispose() {
      enabled = false;
      stop();
      if (!target) return;
      if (owners.get(target) === owner) owners.delete(target);
      target.removeEventListener("pagehide", pagehide);
      target.removeEventListener("pageshow", pageshow);
      target = undefined;
      pageHidden = false;
    },
  };
}
