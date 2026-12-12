import { useComputed } from "@preact/signals-react";
import { useEffect } from "react";
import { AppState } from "react-native";
import { mailLivePath } from "../../../../../src/core/contracts/mail.ts";
import { createMailLive } from "../../../../../src/core/mail-live.ts";
import type { MobileMailboxModel } from "../../../../../src/core/models/mobile-mailbox.ts";
import { API_URL } from "../../config";
import { authClient, organizations, session } from "../../services";

// React Native's URL has no setters; the origin is all the socket needs.
const liveUrl = new URL(API_URL).origin.replace(/^http/, "ws") + mailLivePath;

// React Native's WebSocket takes headers as a third argument (the DOM typing has two).
const NativeWebSocket = WebSocket as unknown as new (
  url: string,
  protocols: null,
  options: { headers: Record<string, string> },
) => WebSocket;

/** The settled account, workspace and role, as web's mailbox delivery context. */
export function useDeliveryContext() {
  return useComputed(() => {
    const user = session.user.value?.id,
      workspace = organizations.activeId.value,
      role = organizations.myRole.value,
      signedIn = session.status.value === "signed-in",
      pending = session.pending.value,
      ready = organizations.status.value === "ready",
      switching = organizations.switching.value;
    return user && workspace && role && signedIn && !pending && ready && !switching
      ? `${user}:${workspace}:${role}`
      : null;
  });
}

/**
 * Live mail signals (ADR 0216) and return refreshes, as web's mailbox runs them.
 * React Native's WebSocket accepts headers, so the socket sends the same stored
 * session cookie the API client sends; the Worker checks session and membership
 * on every connection. The socket closes a minute after the app leaves the
 * foreground; coming back rereads once the list is past its fresh window.
 */
export function useMailLive(model: MobileMailboxModel) {
  const context = useDeliveryContext();
  useEffect(() => {
    const { mail, composer, draftFileActions } = model;
    let lastRefresh = 0,
      pending = false,
      attempts = 0,
      retry: ReturnType<typeof setTimeout> | undefined,
      hiddenTimer: ReturnType<typeof setTimeout> | undefined,
      liveKey: string | null = null;
    const active = () => AppState.currentState === "active";
    // A return reads only past the cache's 30 s fresh window; a live signal always reads.
    const refresh = (signal = false) => {
      if (
        !active() ||
        Date.now() - lastRefresh < 1_000 ||
        !context.peek() ||
        mail.status.peek() !== "ready" ||
        mail.busy.peek() ||
        mail.listing.peek() ||
        mail.refreshing.peek() ||
        composer.saving.peek() ||
        draftFileActions.busy.peek()
      )
        return false;
      lastRefresh = Date.now();
      pending = false;
      void mail.refreshMail(signal ? undefined : { ifStale: true });
      return true;
    };
    // A signal that meets a save, upload or running read retries for about 30 s.
    const signalled = () => {
      pending = true;
      if (retry !== undefined) return;
      attempts = 0;
      const attempt = () => {
        retry = undefined;
        if (!pending || refresh(true) || ++attempts >= 20) return;
        retry = setTimeout(attempt, 1_500);
      };
      attempt();
    };
    const returned = () => (pending ? signalled() : refresh());
    const live = createMailLive({
      open: (events) => {
        const owner = liveKey;
        let socket: WebSocket | null = null,
          closed = false;
        // The cookie read is asynchronous; a socket closed meanwhile never opens.
        void authClient
          .getCookie()
          .then((cookie) => {
            if (closed || liveKey !== owner) return;
            if (!cookie) return events.close();
            socket = new NativeWebSocket(liveUrl, null, { headers: { Cookie: cookie } });
            socket.onopen = events.open;
            socket.onmessage = (event) => events.message(event.data);
            socket.onclose = socket.onerror = events.close;
          })
          .catch(() => {
            if (!closed) events.close();
          });
        return {
          send: (data) => socket?.send(data),
          close: () => {
            closed = true;
            const current = socket;
            socket = null;
            if (!current) return;
            current.onopen = current.onmessage = current.onclose = current.onerror = null;
            current.close();
          },
        };
      },
      onChange: signalled,
      onReconnect: () => {
        if (Date.now() - lastRefresh > 5_000) signalled();
      },
    });
    const unsubscribe = context.subscribe((key) => {
      if (key === liveKey) return;
      live.stop();
      liveKey = key;
      if (key && active()) live.start();
    });
    const appState = AppState.addEventListener("change", (state) => {
      clearTimeout(hiddenTimer);
      if (state === "active") {
        if (liveKey) live.start();
        // A socket that looks open after the phone slept may be dead: probe it now.
        live.check();
        returned();
      } else hiddenTimer = setTimeout(live.stop, 60_000);
    });
    // Coming back to the Mail section reads once the list is stale.
    refresh();
    return () => {
      unsubscribe();
      live.stop();
      clearTimeout(retry);
      clearTimeout(hiddenTimer);
      appState.remove();
    };
  }, [model, context]);
}
