import { useModel } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { Show } from "@preact/signals/utils";
import type { ComponentChildren, TargetedSubmitEvent } from "preact";
import type { z } from "zod";
import type { FormModel } from "../../core/models/form.ts";
import { useServices } from "../services.ts";
import { Alert } from "./Alert.tsx";
import { Button } from "./Button.tsx";
import { Card } from "./Card.tsx";

interface AuthFormProps<S extends z.ZodObject> {
  title: string;
  submitLabel: string;
  disabled?: boolean;
  form: () => FormModel<S>;
  children: (form: FormModel<S>) => ComponentChildren;
  footer: ComponentChildren;
}

export function AuthForm<S extends z.ZodObject>(props: AuthFormProps<S>) {
  const { session } = useServices();
  const form = useModel(props.form);
  useEffect(() => () => form.reset({ cancelPending: true }), [form, session.user.value?.id]);

  function onSubmit(event: TargetedSubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    void form.submit();
  }

  return (
    <div class="auth-form mx-auto max-w-sm">
      <Card>
        <h1 class="mb-6 text-xl font-semibold">{props.title}</h1>
        <form class="flex flex-col gap-4" onSubmit={onSubmit} noValidate>
          {props.children(form)}
          <Show when={session.error}>{(message) => <Alert>{message}</Alert>}</Show>
          <Show when={form.error}>{(message) => <Alert>{message}</Alert>}</Show>
          <Button type="submit" busy={form.submitting.value} disabled={props.disabled}>
            {props.submitLabel}
          </Button>
        </form>
      </Card>
      <p class="mt-4 text-center text-sm text-muted">{props.footer}</p>
    </div>
  );
}
