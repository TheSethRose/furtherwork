import type { ReactNode } from "react";

export function MetaRow({ children }: { children: ReactNode }) {
  return <div className="meta-row">{children}</div>;
}

export function MetaItem({
  icon,
  label,
  children,
}: {
  icon?: ReactNode;
  /** Read by screen readers in place of the icon, like "Licence". */
  label?: string;
  children: ReactNode;
}) {
  return (
    <span className="meta-item">
      {icon}
      <span>
        {label === undefined ? null : (
          <span className="sr-only">{label}: </span>
        )}
        {children}
      </span>
    </span>
  );
}
