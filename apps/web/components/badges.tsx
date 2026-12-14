import type { ReactNode } from "react";
import {
  AlertIcon,
  CheckIcon,
  ClockIcon,
  GlobeIcon,
  InfoIcon,
  LockIcon,
  PauseIcon,
  PlayIcon,
  XIcon,
} from "./icons";
import { kindGlyph } from "./kind-icon";

export function KindBadge({ kind }: { kind: string }) {
  const Glyph = kindGlyph(kind);
  return (
    <span className="badge kind-badge" data-kind={kind}>
      <Glyph size={12} />
      {kind.charAt(0).toUpperCase() + kind.slice(1)}
    </span>
  );
}

export type StatusTone = "neutral" | "info" | "success" | "warning" | "danger";

const STATUS_ICONS = {
  check: CheckIcon,
  clock: ClockIcon,
  alert: AlertIcon,
  x: XIcon,
  info: InfoIcon,
  pause: PauseIcon,
  play: PlayIcon,
};

export type StatusIcon = keyof typeof STATUS_ICONS;

export function StatusBadge({
  tone = "neutral",
  icon,
  children,
}: {
  tone?: StatusTone;
  icon?: StatusIcon;
  children: ReactNode;
}) {
  const Glyph = icon === undefined ? null : STATUS_ICONS[icon];
  return (
    <span className="badge status-badge" data-tone={tone}>
      {Glyph === null ? null : <Glyph size={12} />}
      {children}
    </span>
  );
}

export function VisibilityBadge({
  visibility,
}: {
  visibility: "public" | "private";
}) {
  const Glyph = visibility === "public" ? GlobeIcon : LockIcon;
  return (
    <span className="badge visibility-badge">
      <Glyph size={12} />
      {visibility}
    </span>
  );
}
