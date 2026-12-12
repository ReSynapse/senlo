import {
  computed,
  createModel,
  signal,
  type Model,
  type ModelFactory,
  type ReadonlySignal,
  type Signal,
} from "@preact/signals-core";
import type { z } from "zod";
import { errorMessage } from "../api/client.ts";

type Fields<T> = { [K in keyof T]: Signal<T[K]> };

interface Form<S extends z.ZodObject> {
  fields: Fields<z.input<S>>;
  errors: ReadonlySignal<Partial<Record<keyof z.input<S>, string>>>;
  error: Signal<string | null>;
  submitting: Signal<boolean>;
  isValid: ReadonlySignal<boolean>;
  submit(): Promise<boolean>;
  reset(options?: { cancelPending?: boolean }): void;
}

export type FormModel<S extends z.ZodObject> = Model<Form<S>>;

/**
 * Field signals plus schema validation for any form. Errors appear after the
 * first submit attempt, then update live as the user corrects them. The same
 * schema validates on the server, so client and server messages agree.
 *
 * `createModel` constructors cannot carry type parameters, so this generic
 * factory builds a model per form: `useModel(() => createForm(schema, ...))`.
 */
export function createForm<S extends z.ZodObject>(
  schema: S,
  initial: z.input<S>,
  submit: (value: z.output<S>) => Promise<boolean>,
): FormModel<S> {
  const factory = (): Form<S> => {
    const keys = Object.keys(initial) as (keyof z.input<S>)[];
    const fields = {} as Fields<z.input<S>>;
    for (const key of keys) fields[key] = signal(initial[key]);
    const attempted = signal(false);
    const submitting = signal(false);
    const error = signal<string | null>(null);
    let generation = 0;

    const result = computed(() => {
      const value: Partial<z.input<S>> = {};
      for (const key of keys) value[key] = fields[key].value;
      return schema.safeParse(value);
    });

    const errors = computed(() => {
      const output: Partial<Record<keyof z.input<S>, string>> = {};
      const parsed = result.value;
      if (!attempted.value || parsed.success) return output;
      for (const issue of parsed.error.issues) {
        output[issue.path[0] as keyof z.input<S>] ??= issue.message;
      }
      return output;
    });

    return {
      fields,
      errors,
      error,
      submitting,
      isValid: computed(() => result.value.success),
      async submit(): Promise<boolean> {
        attempted.value = true;
        const parsed = result.value;
        if (!parsed.success || submitting.value) return false;
        const version = generation;
        submitting.value = true;
        error.value = null;
        try {
          const ok = await submit(parsed.data);
          return version === generation && ok;
        } catch (caught) {
          if (version === generation) error.value = errorMessage(caught);
          return false;
        } finally {
          if (version === generation) submitting.value = false;
        }
      },
      reset(options) {
        if (options?.cancelPending) {
          generation++;
          submitting.value = false;
        }
        attempted.value = false;
        error.value = null;
        for (const key of keys) fields[key].value = initial[key];
      },
    };
  };
  // ValidateModel cannot resolve the mapped field type while S is still a
  // type parameter; it resolves once a caller passes a concrete schema.
  const FormConstructor = createModel(factory as unknown as ModelFactory<Form<S>>);
  return new FormConstructor();
}
