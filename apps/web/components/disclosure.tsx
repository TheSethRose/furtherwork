import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@ui-sdk/react/collapsible";
import type { ReactNode } from "react";
import { ChevronRightIcon } from "./icons";

/** A closed panel stays mounted, so a half-filled form keeps its values. */
export function Disclosure({
  title,
  icon,
  defaultOpen = false,
  children,
}: {
  title: ReactNode;
  icon?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  return (
    <Collapsible className="disclosure" defaultOpen={defaultOpen}>
      <CollapsibleTrigger>
        <ChevronRightIcon />
        {icon}
        {title}
      </CollapsibleTrigger>
      <CollapsiblePanel keepMounted>{children}</CollapsiblePanel>
    </Collapsible>
  );
}
