import Link from "next/link";
import type { ReactNode } from "react";
import type { StatusTone } from "./badges";

/** One bordered strip of StatTiles, three to five of them. */
export function StatRow({ children }: { children: ReactNode }) {
  return <div className="stat-row">{children}</div>;
}

export function StatTile({
  label,
  value,
  icon,
  tone = "neutral",
  href,
}: {
  label: string;
  value: number | string;
  icon?: ReactNode;
  tone?: StatusTone;
  href?: string;
}) {
  const content = (
    <>
      <span className="stat-label">
        {icon}
        {label}
      </span>{" "}
      <span className="stat-value num">{value}</span>
    </>
  );
  return href === undefined ? (
    <div className="stat-tile" data-tone={tone}>
      {content}
    </div>
  ) : (
    <Link className="stat-tile" data-tone={tone} href={href}>
      {content}
    </Link>
  );
}
