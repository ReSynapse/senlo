import { signal, type ReadonlySignal } from "@preact/signals-core";
import { useSignal, useSignalEffect } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { useEffect, useState } from "react";
import { Animated, Easing, Pressable, Text, View } from "react-native";
import { CalendarClock, Check, Send, X } from "lucide-react-native";
import type { Mail } from "../../../../../src/core/contracts/mail.ts";
import { laterLabel } from "../../../../../src/core/mail-later.ts";
import type { MobileMailboxModel } from "../../../../../src/core/models/mobile-mailbox.ts";
import { useTheme } from "../../styles";

/** The send the composer just held: for the undo window or until a picked time (ADR 0218). */
export const heldSend = signal<{ id: string; at: number; undo: boolean; key: number } | null>(null);

export function announceHeld(message: Mail, undo: boolean) {
  if (!message.scheduledSendAt) return;
  heldSend.value = { id: message.id, at: message.scheduledSendAt, undo, key: Date.now() };
}

/**
 * "Sending in 5s · Undo" during the undo window, with a bar draining over it,
 * then where the message ended up; "Sends tomorrow 8:00 · Undo" for a scheduled send. Mirrors the web
 * HeldSendToast. Sits just above the shell's tab bar.
 */
export function HeldSendToast({
  model,
  context,
}: {
  model: MobileMailboxModel;
  context: ReadonlySignal<string | null>;
}) {
  useSignals();
  const { colors } = useTheme(),
    { mail } = model;
  const phase = useSignal<"held" | "sent" | "returned" | "late" | null>(null),
    left = useSignal(0);
  // A held send belongs to the account and workspace that sent it.
  useSignalEffect(() => {
    void context.value;
    return () => {
      heldSend.value = null;
    };
  });
  useSignalEffect(() => {
    const held = heldSend.value;
    if (!held) {
      phase.value = null;
      return;
    }
    phase.value = "held";
    const timers: ReturnType<typeof setTimeout>[] = [];
    const settle = () =>
      timers.push(
        setTimeout(() => {
          if (heldSend.peek()?.key === held.key) heldSend.value = null;
        }, 4000),
      );
    if (held.undo) {
      const tick = () => {
        left.value = Math.max(0, Math.ceil((held.at - Date.now()) / 1000));
      };
      tick();
      const interval = setInterval(tick, 250);
      // After the window, check where it went: Sent, back in Drafts, or still on its way.
      const check = async (tries: number) => {
        const latest = await mail.refreshMessage(held.id);
        if (heldSend.peek()?.key !== held.key) return;
        if (latest?.folder === "sent") phase.value = "sent";
        else if (latest && latest.deliveryState === "idle") phase.value = "returned";
        else if (tries > 0) {
          timers.push(setTimeout(() => void check(tries - 1), 3000));
          return;
        } else phase.value = "late";
        settle();
      };
      timers.push(
        setTimeout(
          () => {
            clearInterval(interval);
            void check(5);
          },
          Math.max(0, held.at - Date.now()) + 1500,
        ),
      );
      return () => {
        clearInterval(interval);
        timers.forEach((timer) => clearTimeout(timer));
      };
    }
    timers.push(
      setTimeout(() => {
        if (heldSend.peek()?.key === held.key) heldSend.value = null;
      }, 8000),
    );
    return () => timers.forEach((timer) => clearTimeout(timer));
  });
  async function undo() {
    const held = heldSend.peek();
    if (!held) return;
    heldSend.value = null;
    const draft = await mail.cancelScheduled(held.id);
    if (!draft) {
      // A refused or failed cancel must not look like an undo.
      if (!mail.error.peek())
        mail.error.value = "Couldn’t undo. Check Scheduled; the message may still send.";
      return;
    }
    // Back to the editor with the returned draft, as the web reopens it.
    mail.folder.value = "drafts";
    mail.open(draft);
    model.compose(draft);
  }
  const held = heldSend.value,
    shown = phase.value;
  if (!held || !shown) return null;
  const Icon =
    shown === "held" ? (held.undo ? Send : CalendarClock) : shown === "sent" ? Check : Send;
  const text =
    shown === "held"
      ? held.undo
        ? `Sending in ${left.value}s`
        : `Sends ${laterLabel(held.at)}`
      : shown === "sent"
        ? "Sent"
        : shown === "returned"
          ? "Not sent. It's back in Drafts."
          : "Still sending. Check Sent shortly.";
  return (
    <View pointerEvents="box-none" style={{ height: 0, zIndex: 10 }}>
      <View
        pointerEvents="box-none"
        style={{ position: "absolute", bottom: 12, left: 16, right: 16, alignItems: "center" }}
      >
        <View
          accessibilityRole="text"
          accessibilityLiveRegion="polite"
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            backgroundColor: colors.ink,
            borderRadius: 999,
            paddingLeft: 16,
            paddingRight: 4,
            minHeight: 44,
            maxWidth: "100%",
            overflow: "hidden",
          }}
        >
          <Icon size={15} color={colors.canvas} strokeWidth={1.8} />
          <Text style={{ color: colors.canvas, fontSize: 14, fontWeight: "500", flexShrink: 1 }}>
            {text}
          </Text>
          {shown === "held" ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Undo"
              onPress={() => void undo()}
              hitSlop={4}
              style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 8 }}
            >
              <Text style={{ color: colors.canvas, fontSize: 14, fontWeight: "700" }}>Undo</Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Dismiss"
            onPress={() => (heldSend.value = null)}
            hitSlop={4}
            style={{ width: 40, height: 44, alignItems: "center", justifyContent: "center" }}
          >
            <X size={15} color={colors.canvas} strokeWidth={1.8} />
          </Pressable>
          {shown === "held" && held.undo ? (
            <HeldProgress key={held.key} ms={Math.max(0, held.at - held.key)} />
          ) : null}
        </View>
      </View>
    </View>
  );
}

/** The undo window as a bar along the toast's foot, emptying left to right like the web. */
function HeldProgress({ ms }: { ms: number }) {
  const { colors } = useTheme();
  const scale = useState(() => new Animated.Value(1))[0];
  useEffect(() => {
    const drain = Animated.timing(scale, {
      toValue: 0,
      duration: ms,
      easing: Easing.linear,
      useNativeDriver: true,
    });
    drain.start();
    return () => drain.stop();
  }, [scale, ms]);
  return (
    <Animated.View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={{
        position: "absolute",
        left: 0,
        right: 0,
        bottom: 0,
        height: 3,
        backgroundColor: colors.accent,
        transformOrigin: "left",
        transform: [{ scaleX: scale }],
      }}
    />
  );
}
