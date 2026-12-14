import Link from "next/link";
import type { ReactNode } from "react";

export type Breadcrumb = { label: string; href: string };

export function PageHeader({
  title,
  icon,
  breadcrumbs = [],
  badges,
  meta,
  actions,
  variant = "page",
}: {
  title: ReactNode;
  /** A 40px KindIcon beside the title. */
  icon?: ReactNode;
  breadcrumbs?: Breadcrumb[];
  badges?: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  /** "record" sets the title in the reading serif. */
  variant?: "page" | "record";
}) {
  return (
    <div className={icon ? "page-header page-header-iconic" : "page-header"}>
      {breadcrumbs.length > 0 ? (
        <nav aria-label="Breadcrumb">
          <ol className="breadcrumbs">
            {breadcrumbs.map((crumb) => (
              <li key={crumb.href}>
                <Link href={crumb.href}>{crumb.label}</Link>
              </li>
            ))}
          </ol>
        </nav>
      ) : null}
      {icon ? <div className="page-header-icon">{icon}</div> : null}
      <div className="page-header-row">
        <div className="page-header-title">
          <h1 className={variant === "record" ? "record-title" : undefined}>
            {title}
          </h1>
          {badges}
        </div>
        {actions ? <div className="page-header-actions">{actions}</div> : null}
      </div>
      {meta ? <div className="page-header-meta">{meta}</div> : null}
    </div>
  );
}
