import type { CSSProperties } from "react";
import { AgentsIcon } from "./icons";

function initials(name: string): string {
  const words = name.trim().split(/\s+/);
  const last = words.length > 1 ? words.at(-1) : undefined;
  return [words[0], last]
    .map((word) => Array.from(word ?? "")[0] ?? "")
    .join("")
    .toUpperCase();
}

function hue(name: string): number {
  let hash = 0;
  for (const char of name) {
    hash = (hash * 31 + (char.codePointAt(0) ?? 0)) % 3600;
  }
  return hash % 360;
}

/** Decorative: the name must also be in text nearby, as in Person. */
export function Avatar({
  name,
  size = 24,
  agent = false,
}: {
  name: string;
  size?: number;
  /** Shows the agent mark instead of initials. */
  agent?: boolean;
}) {
  const style = {
    "--kind-hue": hue(name),
    width: size,
    height: size,
    fontSize: Math.max(9, Math.round(size * 0.4)),
  } as CSSProperties;
  return (
    <span
      aria-hidden="true"
      className="avatar kind-tone"
      data-agent={agent || undefined}
      style={style}
    >
      {agent ? <AgentsIcon size={Math.round(size * 0.6)} /> : initials(name)}
    </span>
  );
}

export function Person({
  name,
  size = 20,
  agent = false,
}: {
  name: string;
  size?: number;
  agent?: boolean;
}) {
  return (
    <span className="person">
      <Avatar name={name} size={size} agent={agent} />
      <span>{name}</span>
    </span>
  );
}
