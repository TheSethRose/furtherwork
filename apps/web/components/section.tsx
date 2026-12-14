import type { ReactNode } from "react";

/** A count in a pill, for section headers and tabs. */
export function Count({ value }: { value: number }) {
  return <span className="count-pill num">{value}</span>;
}

export function Section({
  title,
  icon,
  count,
  actions,
  children,
  variant = "plain",
  level = 2,
  id,
  label,
}: {
  title: ReactNode;
  icon?: ReactNode;
  count?: number | undefined;
  actions?: ReactNode;
  children: ReactNode;
  /** "card" adds the bordered surface. Use it rarely. */
  variant?: "plain" | "card";
  level?: 2 | 3;
  id?: string;
  /** Names the region. Pass the aria-label the old section had. */
  label?: string;
}) {
  const Heading = level === 2 ? "h2" : "h3";
  return (
    <section
      className={variant === "card" ? "section card" : "section"}
      id={id}
      aria-label={label}
    >
      <div className="section-header">
        {icon}
        <Heading className="section-title">{title}</Heading>
        {count === undefined ? null : <Count value={count} />}
        {actions ? <div className="section-actions">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}
