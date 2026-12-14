import type { ReactNode } from "react";
import { InboxIcon } from "./icons";

export function EmptyState({
  children,
  icon,
  action,
}: {
  children: ReactNode;
  icon?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      {icon ?? <InboxIcon />}
      <p>{children}</p>
      {action}
    </div>
  );
}
