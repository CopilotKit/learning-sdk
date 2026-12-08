"use client";

import {
  createLearningController,
  type LearningLogger,
  type LearningOptions,
  missingLearningLogger,
} from "@learning-sdk/browser/auto";
import {
  createContext,
  createElement,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

export type {
  LearningEvent,
  LearningLog,
  LearningLogger,
  LearningOptions,
} from "@learning-sdk/browser/auto";

export interface LearningProviderProps extends LearningOptions {
  captureWhen?: unknown;
  children?: ReactNode;
}

const LogContext = createContext<LearningLogger | undefined>(undefined);

export function LearningProvider({ captureWhen, children, ...options }: LearningProviderProps) {
  const current = useRef(options);
  const [controller] = useState(() => createLearningController(() => current.current));

  useLayoutEffect(() => {
    current.current = options;
  });
  useLayoutEffect(() => () => controller.dispose(), [controller]);

  const enabled = Boolean(captureWhen);
  useLayoutEffect(() => {
    controller.setEnabled(enabled);
    return () => controller.setEnabled(false);
  }, [controller, enabled]);

  return createElement(LogContext.Provider, { value: controller.log }, children);
}

export function useLearningLog<
  Events extends object = Record<string, unknown>,
>(): LearningLogger<Events> {
  return (useContext(LogContext) ?? missingLearningLogger()) as LearningLogger<Events>;
}
