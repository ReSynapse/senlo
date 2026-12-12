import { useSignal, useSignalEffect } from "@preact/signals";
import { useRef } from "preact/hooks";
import { For, Show } from "@preact/signals/utils";
import { Inbox, Mail, MessageCircle, Search, X } from "lucide-preact";
import type { TargetedSubmitEvent } from "preact";
import { useLocation } from "preact-iso";
import type { ChatMail } from "../../core/models/chat.ts";
import { Alert } from "../components/Alert.tsx";
import { Button } from "../components/Button.tsx";
import { ChatAnswer } from "../components/ChatAnswer.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { TextField } from "../components/TextField.tsx";
import { useServices } from "../services.ts";

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const numberFormat = new Intl.NumberFormat();
function MailLine({ mail }: { mail: ChatMail }) {
  return (
    <span class="min-w-0">
      <span class="block break-words font-medium">{mail.subject}</span>
      <span class="block break-words text-xs text-muted">
        {mail.from} · {dateFormat.format(new Date(mail.receivedAt))}
      </span>
    </span>
  );
}

export function Chat() {
  const { chat, organizations } = useServices();
  const { route, query } = useLocation();
  const question = useSignal(""),
    find = useSignal("");
  const thread = useRef<HTMLOListElement>(null);
  // A new question or answer comes into view above the question box, like a chat.
  useSignalEffect(() => {
    if (!chat.entries.value.length) return;
    requestAnimationFrame(() =>
      thread.current?.lastElementChild?.scrollIntoView({ block: "nearest", behavior: "smooth" }),
    );
  });

  useSignalEffect(() => {
    if (organizations.activeId.value) void chat.load();
  });
  // "Ask about this" in the reader arrives as ?mail=<id>.
  useSignalEffect(() => {
    if (organizations.activeId.value && query.mail) {
      void chat.attachById(query.mail);
      route("/app/chat", true);
    }
  });

  async function onAsk(event: TargetedSubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (await chat.ask(question.peek())) question.value = "";
  }
  async function onAskWithFound() {
    if (await chat.askWithFound()) question.value = "";
  }
  async function onCatchUp() {
    const text = await chat.catchUp();
    if (text) question.value = text;
  }
  async function useInDraft(answer: string) {
    const id = await chat.useInDraft(answer);
    if (id) route(`/app?mail=${encodeURIComponent(id)}`);
  }
  const settings = chat.settings;

  return (
    <div class="flex flex-col gap-6">
      <PageHeader
        title="Chat"
        description="Ask about mail you pick, or let it search your mail and choose what to send. Chats are not saved."
        actions={
          <Show when={() => chat.entries.value.length > 0 || chat.attached.value.length > 0}>
            <Button variant="secondary" onClick={() => chat.newChat()}>
              New chat
            </Button>
          </Show>
        }
      />

      <Show when={() => settings.value?.enabled === false}>
        <p class="text-sm text-muted">AI chat is not available in this workspace yet.</p>
      </Show>
      <Show when={() => settings.value?.enabled}>
        <section
          aria-label="Before you ask"
          class="rounded-card border border-line bg-surface p-3 text-sm"
        >
          <p>
            Answers come from <strong>{settings.value?.modelName}</strong> on{" "}
            {settings.value?.provider}. {settings.value?.retention}
          </p>
          <p class="mt-1 text-muted">
            {numberFormat.format(settings.value?.budget.remainingTokens ?? 0)} tokens left today.
            Answers are text only; the assistant cannot send or change mail.
          </p>
        </section>

        <section aria-label="Mail in this question" class="flex flex-col gap-3">
          <h2 class="text-sm font-semibold">Mail in this question</h2>
          <Show
            when={chat.canAttachMail}
            fallback={
              <p class="text-sm text-muted">
                AI for mail is off in this workspace, so mail cannot be attached. Questions without
                mail still work.
              </p>
            }
          >
            <Show when={() => chat.attached.value.length === 0}>
              <p class="text-sm text-muted">
                None yet. Only the messages listed here are sent with your question.
              </p>
            </Show>
            <ul class="flex flex-col gap-2 empty:hidden">
              <For each={chat.attached} getKey={(mail) => mail.id}>
                {(mail) => (
                  <li class="flex items-center justify-between gap-3 rounded-card border border-line bg-surface p-3 text-sm">
                    <span class="flex min-w-0 items-center gap-3">
                      <Mail size={16} aria-hidden="true" />
                      <MailLine mail={mail} />
                    </span>
                    <Button
                      variant="ghost"
                      aria-label={`Remove ${mail.subject}`}
                      onClick={() => chat.detach(mail.id)}
                    >
                      <X size={16} aria-hidden="true" />
                    </Button>
                  </li>
                )}
              </For>
            </ul>
            <form
              role="search"
              class="flex flex-wrap items-end gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void chat.searchMail(find.peek());
              }}
            >
              <div class="min-w-0 flex-1 sm:max-w-sm">
                <TextField
                  label="Find mail to attach"
                  value={find}
                  placeholder="Name, address or phrase"
                />
              </div>
              <Button type="submit" variant="secondary" busy={chat.searching.value}>
                <Search size={16} aria-hidden="true" /> Find
              </Button>
              <Button
                variant="ghost"
                disabled={chat.searching.value}
                onClick={() => void onCatchUp()}
              >
                <Inbox size={16} aria-hidden="true" /> Catch me up
              </Button>
            </form>
            <ul
              aria-label="Mail found"
              class="flex flex-col divide-y divide-line rounded-card border border-line bg-surface empty:hidden"
            >
              <For each={chat.results} getKey={(mail) => mail.id}>
                {(mail) => (
                  <li class="flex items-center justify-between gap-3 p-3 text-sm">
                    <MailLine mail={mail} />
                    <Button
                      variant="secondary"
                      aria-label={`Attach ${mail.subject}`}
                      disabled={chat.attached.value.some((item) => item.id === mail.id)}
                      onClick={() => chat.attach(mail)}
                    >
                      Attach
                    </Button>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </section>

        <ol ref={thread} aria-label="Conversation" class="chat-thread empty:hidden">
          <For each={chat.entries}>
            {(entry) =>
              entry.role === "user" ? (
                <li class="chat-turn chat-mine">
                  <span class="sr-only">You: </span>
                  <p class="whitespace-pre-wrap break-words">{entry.content}</p>
                </li>
              ) : (
                <li class="chat-turn chat-answer">
                  <span class="chat-answer-label">
                    <MessageCircle size={14} aria-hidden="true" /> Answer
                  </span>
                  <ChatAnswer
                    text={entry.content}
                    sources={entry.sources.map((mail) =>
                      mail ? { id: mail.id, label: mail.subject } : null,
                    )}
                    unverifiedLinks={entry.unverifiedLinks}
                  />
                  {entry.omitted.length > 0 && (
                    <p class="text-xs text-muted">
                      Left out to fit: {entry.omitted.map((mail) => mail.subject).join(", ")}.
                    </p>
                  )}
                  <div>
                    <Button
                      variant="secondary"
                      busy={chat.busy.value}
                      onClick={() => void useInDraft(entry.content)}
                    >
                      {chat.attached.value.length ? "Use in reply" : "Use in new message"}
                    </Button>
                  </div>
                </li>
              )
            }
          </For>
        </ol>

        <Show when={chat.found}>
          {(found) => (
            <section
              aria-label="Mail found for your question"
              class="flex flex-col gap-3 rounded-card border border-line bg-surface p-3 text-sm"
            >
              {found.messages.length ? (
                <p>
                  Found {found.messages.length}{" "}
                  {found.messages.length === 1 ? "message" : "messages"}
                  {found.searches.length ? ` for ${found.searches.join(", ")}` : ""}. Only the ones
                  you tick go to {settings.value?.modelName}.
                </p>
              ) : (
                <p>
                  No mail matched
                  {found.searches.length ? ` ${found.searches.join(", ")}` : " that question"}. Try
                  other words, or find mail to attach above.
                </p>
              )}
              <ul class="flex flex-col divide-y divide-line empty:hidden">
                {found.messages.map((mail) => (
                  <li key={mail.id} class="py-2">
                    <label class="flex items-start gap-3">
                      <input
                        type="checkbox"
                        class="mt-1"
                        checked={found.picked.includes(mail.id)}
                        onChange={() => chat.togglePicked(mail.id)}
                      />
                      <MailLine mail={mail} />
                    </label>
                  </li>
                ))}
              </ul>
              <div class="flex flex-wrap gap-2">
                {found.messages.length > 0 && (
                  <Button
                    busy={chat.busy.value}
                    disabled={!found.picked.length}
                    onClick={() => void onAskWithFound()}
                  >
                    Ask with {found.picked.length}{" "}
                    {found.picked.length === 1 ? "message" : "messages"}
                  </Button>
                )}
                <Button variant="ghost" onClick={() => chat.dismissFound()}>
                  {found.messages.length ? "Cancel" : "Close"}
                </Button>
              </div>
            </section>
          )}
        </Show>

        <Show when={chat.error}>{(message) => <Alert>{message}</Alert>}</Show>

        <form class="chat-ask" onSubmit={onAsk} noValidate>
          <TextField label="Question" value={question} multiline />
          <div class="flex flex-wrap gap-2">
            <Button type="submit" busy={chat.busy.value} disabled={!question.value.trim()}>
              Ask
            </Button>
            <Show when={chat.canAttachMail}>
              <Button
                variant="secondary"
                busy={chat.finding.value}
                disabled={!question.value.trim() || chat.busy.value}
                onClick={() => void chat.findInMail(question.peek())}
              >
                <Search size={16} aria-hidden="true" /> Search my mail
              </Button>
            </Show>
          </div>
        </form>
      </Show>
    </div>
  );
}
