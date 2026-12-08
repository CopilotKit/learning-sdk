import {
  DestroyRef,
  type EnvironmentProviders,
  effect,
  InjectionToken,
  inject,
  makeEnvironmentProviders,
  NgZone,
  PLATFORM_ID,
  provideAppInitializer,
  type Signal,
  untracked,
} from "@angular/core";
import {
  createLearningController,
  type LearningLogger,
  type LearningOptions,
  missingLearningLogger,
} from "@learning-sdk/browser/auto";

export type {
  LearningEvent,
  LearningLog,
  LearningLogger,
  LearningOptions,
} from "@learning-sdk/browser/auto";

export interface AngularLearningOptions extends LearningOptions {
  captureWhen?: Signal<unknown>;
}

const Options = new InjectionToken<AngularLearningOptions>("Learning options");
const Controller = new InjectionToken<ReturnType<typeof createLearningController>>(
  "Learning controller",
);

export function provideLearning(
  options: AngularLearningOptions | (() => AngularLearningOptions) = {},
): EnvironmentProviders {
  return makeEnvironmentProviders([
    { provide: Options, useFactory: typeof options === "function" ? options : () => options },
    {
      provide: Controller,
      useFactory: () => {
        const settings = inject(Options);
        const controller = createLearningController(() => settings);
        inject(DestroyRef).onDestroy(controller.dispose);
        return controller;
      },
    },
    provideAppInitializer(() => {
      if (inject(PLATFORM_ID) !== "browser") return;
      const controller = inject(Controller);
      const zone = inject(NgZone);
      const { captureWhen } = inject(Options);
      if (captureWhen) {
        effect(() => {
          const enabled = Boolean(captureWhen());
          untracked(() => zone.runOutsideAngular(() => controller.setEnabled(enabled)));
        });
      }
    }),
  ]);
}

export function injectLearningLog<
  Events extends object = Record<string, unknown>,
>(): LearningLogger<Events> {
  const controller = inject(Controller, { optional: true });
  return (controller?.log ?? missingLearningLogger()) as LearningLogger<Events>;
}
