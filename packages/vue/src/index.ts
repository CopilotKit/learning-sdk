import {
  createLearningController,
  type LearningLogger,
  type LearningOptions,
  missingLearningLogger,
} from "@learning-sdk/browser/auto";
import {
  type InjectionKey,
  inject,
  type MaybeRefOrGetter,
  onMounted,
  onScopeDispose,
  provide,
  toValue,
  watch,
} from "vue";

export type {
  LearningEvent,
  LearningLog,
  LearningLogger,
  LearningOptions,
} from "@learning-sdk/browser/auto";

export interface VueLearningOptions extends LearningOptions {
  captureWhen?: MaybeRefOrGetter<unknown>;
}

const LogKey: InjectionKey<LearningLogger> = Symbol("Learning logger");

export function provideLearning(options: VueLearningOptions = {}) {
  const controller = createLearningController(() => options);
  provide(LogKey, controller.log);
  onMounted(() => {
    watch(
      () => Boolean(toValue(options.captureWhen)),
      (enabled) => controller.setEnabled(enabled),
      {
        immediate: true,
        flush: "sync",
      },
    );
  });
  onScopeDispose(controller.dispose);
}

export function useLearningLog<
  Events extends object = Record<string, unknown>,
>(): LearningLogger<Events> {
  return (inject(LogKey, undefined) ?? missingLearningLogger()) as LearningLogger<Events>;
}
