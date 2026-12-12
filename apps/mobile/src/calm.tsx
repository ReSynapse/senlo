/**
 * Calm native primitives that mirror the web app's (DESIGN.md principle 7 and
 * "Loading"): typing dots, breathing row shapes, a refresh pill, floating
 * notices, icon buttons, small pills and a confirmation dialog. Indicators wait
 * ~250ms before they appear and hold still under Reduce Motion.
 */
import { useEffect, useState, type ComponentType, type ReactNode } from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Animated,
  Easing,
  Modal,
  Pressable,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import type { LucideProps } from "lucide-react-native";
import Svg, { Circle, Defs, G, LinearGradient, Path, RadialGradient, Stop } from "react-native-svg";
import { personTone } from "../../../src/core/mail-stream.ts";
import { useTheme } from "./styles";

export type IconType = ComponentType<LucideProps>;

function useReduceMotion() {
  const [reduce, setReduce] = useState(false);
  useEffect(() => {
    let alive = true;
    void AccessibilityInfo.isReduceMotionEnabled().then((value) => alive && setReduce(value));
    const listener = AccessibilityInfo.addEventListener("reduceMotionChanged", setReduce);
    return () => {
      alive = false;
      listener.remove();
    };
  }, []);
  return reduce;
}

/** Shows children only after `delay` ms, so fast loads never flash. */
export function Delayed({ children, delay = 250 }: { children: ReactNode; delay?: number }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), delay);
    return () => clearTimeout(timer);
  }, [delay]);
  return shown ? <>{children}</> : null;
}

/** Three typing dots, the conversation motif. Decorative; pair it with text. */
export function TypingDots({ color }: { color?: string }) {
  const { colors } = useTheme();
  const reduce = useReduceMotion();
  const phase = useState(() => new Animated.Value(0))[0];
  useEffect(() => {
    if (reduce) return;
    const loop = Animated.loop(
      Animated.timing(phase, {
        toValue: 1,
        duration: 1200,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [phase, reduce]);
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{ flexDirection: "row", gap: 3, alignItems: "center" }}
    >
      {[0, 1, 2].map((i) => (
        <Animated.View
          key={i}
          style={{
            width: 5,
            height: 5,
            borderRadius: 3,
            backgroundColor: color ?? colors.muted,
            opacity: reduce
              ? 0.6
              : phase.interpolate({
                  inputRange: [0, i * 0.18, i * 0.18 + 0.2, i * 0.18 + 0.4, 1],
                  outputRange: [0.35, 0.35, 1, 0.35, 0.35],
                }),
          }}
        />
      ))}
    </View>
  );
}

/** A status line for a section that is loading: a small typing bubble and its label. */
export function LoadingLine({ label, style }: { label: string; style?: StyleProp<ViewStyle> }) {
  const { colors, ui } = useTheme();
  return (
    <Delayed>
      <View
        accessibilityRole="text"
        accessibilityLabel={label}
        accessibilityLiveRegion="polite"
        style={[ui.row, { paddingVertical: 6 }, style]}
      >
        <View
          style={{
            backgroundColor: colors.bubble,
            paddingHorizontal: 9,
            paddingVertical: 8,
            borderRadius: 12,
            borderBottomLeftRadius: 3,
          }}
        >
          <TypingDots />
        </View>
        <Text style={ui.muted}>{label}</Text>
      </View>
    </Delayed>
  );
}

/** Quiet shapes of message rows while the first page of a list loads. */
export function RowsSkeleton({ label, rows = 6 }: { label: string; rows?: number }) {
  const { colors } = useTheme();
  const reduce = useReduceMotion();
  const breath = useState(() => new Animated.Value(0))[0];
  useEffect(() => {
    if (reduce) return;
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(breath, { toValue: 1, duration: 900, useNativeDriver: true }),
        Animated.timing(breath, { toValue: 0, duration: 900, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [breath, reduce]);
  const shape = (width: `${number}%`, faint = false) => (
    <View
      style={{
        width,
        height: 10,
        borderRadius: 5,
        backgroundColor: colors.line,
        opacity: faint ? 0.6 : 1,
      }}
    />
  );
  return (
    <Delayed>
      <View accessibilityRole="text" accessibilityLabel={label} accessibilityLiveRegion="polite">
        {Array.from({ length: rows }, (_, i) => (
          <Animated.View
            key={i}
            importantForAccessibility="no-hide-descendants"
            style={{
              flexDirection: "row",
              gap: 12,
              paddingHorizontal: 20,
              paddingVertical: 16,
              opacity: reduce
                ? 0.7
                : breath.interpolate({ inputRange: [0, 1], outputRange: [0.45, 0.9] }),
            }}
          >
            <View
              style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: colors.line }}
            />
            <View style={{ flex: 1, gap: 8, paddingTop: 2 }}>
              {shape("36%")}
              {shape("72%")}
              {shape("90%", true)}
            </View>
          </Animated.View>
        ))}
      </View>
    </Delayed>
  );
}

/** A small floating pill over content that stays on screen while it refreshes. */
export function RefreshPill({ label }: { label: string }) {
  const { colors } = useTheme();
  return (
    <Delayed>
      <View
        pointerEvents="none"
        style={{ position: "absolute", top: 8, left: 0, right: 0, alignItems: "center", zIndex: 5 }}
      >
        <View
          accessibilityRole="text"
          accessibilityLiveRegion="polite"
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 7,
            backgroundColor: colors.selection,
            borderRadius: 999,
            paddingHorizontal: 12,
            paddingVertical: 6,
          }}
        >
          <TypingDots color={colors.accent} />
          <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "600" }}>{label}</Text>
        </View>
      </View>
    </Delayed>
  );
}

/** A floating notice pill near the bottom. Confirmations fade after five seconds. */
export function Toast({
  message,
  tone = "info",
  dismiss,
}: {
  message: string | null | undefined;
  tone?: "info" | "error";
  dismiss?: () => void;
}) {
  const { colors } = useTheme();
  useEffect(() => {
    if (!message || tone === "error" || !dismiss) return;
    const timer = setTimeout(dismiss, 5000);
    return () => clearTimeout(timer);
  }, [message, tone, dismiss]);
  if (!message) return null;
  return (
    <View
      pointerEvents="box-none"
      style={{ position: "absolute", bottom: 20, left: 16, right: 16, alignItems: "center" }}
    >
      <Pressable
        accessibilityRole={tone === "error" ? "alert" : "text"}
        accessibilityLiveRegion="polite"
        accessibilityHint={dismiss ? "Double tap to dismiss" : undefined}
        onPress={dismiss}
        style={{
          backgroundColor: tone === "error" ? colors.dangerSurface : colors.ink,
          borderRadius: 999,
          paddingHorizontal: 16,
          paddingVertical: 10,
          minHeight: 44,
          justifyContent: "center",
          maxWidth: "100%",
        }}
      >
        <Text
          style={{
            color: tone === "error" ? colors.danger : colors.canvas,
            fontSize: 14,
            fontWeight: "500",
          }}
        >
          {message}
        </Text>
      </Pressable>
    </View>
  );
}

/** A 44pt round icon button; the label is its accessible name. Busy swaps the icon for a spinner. */
export function IconButton({
  icon: Icon,
  label,
  onPress,
  disabled,
  busy,
  active,
  activeColor,
  size = 18,
}: {
  icon: IconType;
  label: string;
  onPress: () => void;
  disabled?: boolean;
  busy?: boolean;
  active?: boolean;
  activeColor?: string;
  size?: number;
}) {
  const { colors } = useTheme();
  const color = active ? (activeColor ?? colors.accent) : colors.ink;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{
        disabled: Boolean(disabled || busy),
        selected: active,
        busy: Boolean(busy),
      }}
      disabled={disabled || busy}
      onPress={onPress}
      hitSlop={4}
      style={({ pressed }) => ({
        width: 44,
        height: 44,
        borderRadius: 22,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: pressed ? colors.selection : "transparent",
        opacity: disabled && !busy ? 0.4 : 1,
      })}
    >
      {busy ? (
        <ActivityIndicator size="small" color={color} />
      ) : (
        <Icon
          size={size}
          color={color}
          fill={active && activeColor ? activeColor : "none"}
          strokeWidth={1.8}
        />
      )}
    </Pressable>
  );
}

/** A soft pill for secondary actions and filters; hugs its label. */
export function Pill({
  label,
  onPress,
  icon: Icon,
  selected,
  disabled,
  busy,
  tone = "quiet",
  dotColor,
  accessibilityLabel,
}: {
  label: string;
  onPress: () => void;
  icon?: IconType;
  selected?: boolean;
  disabled?: boolean;
  /** The pill started the running work: a spinner replaces its icon, at full strength. */
  busy?: boolean;
  tone?: "quiet" | "accent" | "danger";
  dotColor?: string;
  accessibilityLabel?: string;
}) {
  const { colors } = useTheme();
  const ink = tone === "accent" ? colors.accentInk : tone === "danger" ? colors.danger : colors.ink;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: Boolean(disabled || busy), selected, busy: Boolean(busy) }}
      disabled={disabled || busy}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        alignSelf: "flex-start",
        gap: 7,
        minHeight: 44,
        paddingHorizontal: 15,
        borderRadius: 999,
        borderWidth: tone === "accent" ? 0 : 1,
        borderColor: selected ? colors.accent : colors.line,
        backgroundColor:
          tone === "accent"
            ? colors.accent
            : selected || pressed
              ? colors.selection
              : colors.surface,
        opacity: disabled && !busy ? 0.5 : 1,
      })}
    >
      {busy ? <ActivityIndicator size="small" color={ink} /> : null}
      {dotColor ? (
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: dotColor }} />
      ) : null}
      {Icon && !busy ? <Icon size={16} color={ink} strokeWidth={1.8} /> : null}
      <Text style={{ color: ink, fontSize: 15, fontWeight: tone === "accent" ? "600" : "500" }}>
        {label}
      </Text>
    </Pressable>
  );
}

export const initials = (value: string) =>
  value
    .split(/\s+/)
    .map((part) => part[0])
    .filter(Boolean)
    .slice(0, 2)
    .join("")
    .toUpperCase();

/** A circle with the person's initials in their stable tint (personTone). */
export function Avatar({
  name,
  address,
  size = 36,
}: {
  name: string;
  address: string;
  size?: number;
}) {
  const { categoryColors, toneColors } = useTheme();
  const tone = personTone(address);
  return (
    <View
      importantForAccessibility="no"
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: toneColors[tone],
      }}
    >
      <Text style={{ fontSize: size * 0.36, fontWeight: "600", color: categoryColors[tone] }}>
        {initials(name || address)}
      </Text>
    </View>
  );
}

/** A centred confirmation dialog for destructive or replacing choices. */
export function ConfirmDialog({
  title,
  body,
  confirmLabel,
  cancelLabel = "Cancel",
  danger,
  busy,
  error,
  onConfirm,
  onCancel,
  children,
}: {
  title: string;
  body?: string;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
  children?: ReactNode;
}) {
  const { colors, ui } = useTheme();
  return (
    <Modal visible transparent animationType="fade" onRequestClose={() => !busy && onCancel()}>
      <Pressable
        accessibilityLabel="Close dialog"
        onPress={() => !busy && onCancel()}
        style={[ui.dialogBackdrop, { justifyContent: "center" }]}
      >
        <Pressable
          accessibilityViewIsModal
          onPress={() => undefined}
          style={[ui.dialog, { padding: 24, gap: 14 }]}
        >
          <Text accessibilityRole="header" style={ui.dialogTitle}>
            {title}
          </Text>
          {body ? <Text style={ui.muted}>{body}</Text> : null}
          {children}
          {error ? (
            <Text accessibilityRole="alert" style={ui.alert}>
              {error}
            </Text>
          ) : null}
          {/* Phones stack the actions full width, the confirming one on top (DESIGN.md). */}
          <View style={{ gap: 8 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={confirmLabel}
              accessibilityState={{ disabled: Boolean(busy), busy: Boolean(busy) }}
              disabled={busy}
              onPress={onConfirm}
              style={{
                flexDirection: "row",
                gap: 8,
                minHeight: 44,
                paddingHorizontal: 16,
                borderRadius: 999,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: danger ? colors.danger : colors.accent,
              }}
            >
              {busy ? (
                <ActivityIndicator
                  size="small"
                  color={danger ? colors.surface : colors.accentInk}
                />
              ) : null}
              <Text
                style={{
                  color: danger ? colors.surface : colors.accentInk,
                  fontSize: 15,
                  fontWeight: "600",
                }}
              >
                {confirmLabel}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={cancelLabel}
              accessibilityState={{ disabled: Boolean(busy) }}
              disabled={busy}
              onPress={onCancel}
              style={({ pressed }) => ({
                minHeight: 44,
                paddingHorizontal: 16,
                borderRadius: 999,
                alignItems: "center",
                justifyContent: "center",
                borderWidth: 1,
                borderColor: colors.line,
                backgroundColor: pressed ? colors.selection : colors.surface,
                opacity: busy ? 0.5 : 1,
              })}
            >
              <Text style={{ color: colors.ink, fontSize: 15, fontWeight: "500" }}>
                {cancelLabel}
              </Text>
            </Pressable>
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

/** The page heading used by every view in the mailbox shell. */
export function PageTitle({
  title,
  subtitle,
  right,
}: {
  title: string;
  subtitle?: string | null;
  right?: ReactNode;
}) {
  const { ui } = useTheme();
  return (
    <View style={{ gap: 4 }}>
      <View style={ui.row}>
        <Text accessibilityRole="header" style={[ui.title, ui.grow]} numberOfLines={2}>
          {title}
        </Text>
        {right}
      </View>
      {subtitle ? <Text style={ui.muted}>{subtitle}</Text> : null}
    </View>
  );
}

/**
 * The ReSynapse mark (DESIGN.md "Brand mark"): an R drawn as a synapse, speed lines
 * on its left and a glowing node where the strokes meet, cyan to violet. Same
 * geometry as scripts/app-icons.mjs, which draws the app icons. `size` is the width.
 */
export function BrandMark({ size = 24 }: { size?: number }) {
  const { colors, isDark } = useTheme();
  const stroke = "url(#rs-mark)";
  return (
    <Svg
      width={size}
      height={(size * 337) / 436}
      viewBox="37 46 436 337"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <Defs>
        <LinearGradient
          id="rs-mark"
          gradientUnits="userSpaceOnUse"
          x1="140"
          y1="60"
          x2="470"
          y2="390"
        >
          {/* Light canvases take a deeper cyan so the top stroke still reads. */}
          <Stop offset="0" stopColor={isDark ? "#17d6ea" : "#0ba9c2"} />
          <Stop offset="0.6" stopColor="#1f83ff" />
          <Stop offset="1" stopColor="#6c37ff" />
        </LinearGradient>
        <RadialGradient id="rs-glow">
          <Stop offset="0" stopColor="#67f3ff" stopOpacity={0.7} />
          <Stop offset="1" stopColor="#17d6ea" stopOpacity={0} />
        </RadialGradient>
      </Defs>
      <G fill="none" stroke={stroke} strokeWidth={16} strokeLinecap="round" strokeLinejoin="round">
        <Circle cx={174} cy={76} r={16} />
        <Path d="M190 76H370A72 72 0 0 1 370 220H330" />
        <Path d="M222 122L430 340" />
        <Path d="M306 232L200 340" />
        <Circle cx={442} cy={352} r={17} />
        <Circle cx={188} cy={352} r={17} />
      </G>
      <Path
        d="M148 180H210M92 246H184M148 278H208M72 213H280"
        fill="none"
        stroke={stroke}
        strokeWidth={10}
        strokeLinecap="round"
      />
      <G fill={stroke}>
        <Circle cx={102} cy={180} r={5} />
        <Circle cx={126} cy={180} r={5} />
        <Circle cx={48} cy={213} r={5} />
        <Circle cx={70} cy={246} r={5} />
        <Circle cx={125} cy={278} r={5} />
      </G>
      <Circle cx={318} cy={220} r={27} fill={colors.canvas} />
      <Circle cx={318} cy={220} r={46} fill="url(#rs-glow)" />
      <Circle cx={318} cy={220} r={14} fill="#c9fbff" stroke="#17d6ea" strokeWidth={7} />
    </Svg>
  );
}

/** Starting the app: the mark centred over the typing bubble and its label. */
export function BootScreen({ label }: { label: string }) {
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 16 }}>
      <BrandMark size={64} />
      <LoadingLine label={label} />
    </View>
  );
}
