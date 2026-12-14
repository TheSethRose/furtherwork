import type { ReactNode } from "react";

export function Mono({
  children,
  title,
}: {
  children: ReactNode;
  title?: string;
}) {
  return (
    <code className="mono" title={title}>
      {children}
    </code>
  );
}
