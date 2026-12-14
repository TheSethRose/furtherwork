"use client";

import { Tooltip, TooltipContent, TooltipTrigger } from "@ui-sdk/react/tooltip";
import Link from "next/link";
import type { ReactNode } from "react";

/** The tooltip shows the same words as the accessible name unless `tooltip` is set. */
export function IconButton({
  label,
  tooltip,
  href,
  tone = "default",
  disabled = false,
  onClick,
  type = "button",
  children,
}: {
  label: string;
  /** Shorter visible hint when the accessible name is long. */
  tooltip?: string;
  /** Renders a link instead of a button. */
  href?: string;
  tone?: "default" | "danger";
  disabled?: boolean;
  onClick?: () => void;
  type?: "button" | "submit";
  /** The icon. */
  children: ReactNode;
}) {
  const shared = {
    "aria-label": label,
    className: "icon-button",
    "data-tone": tone,
  };
  return (
    <Tooltip
      type={
        tooltip === undefined || tooltip === label ? "label" : "description"
      }
    >
      {href === undefined ? (
        <TooltipTrigger
          {...shared}
          disabled={disabled}
          onClick={() => onClick?.()}
          type={type}
        >
          {children}
        </TooltipTrigger>
      ) : (
        <TooltipTrigger {...shared} render={<Link href={href} />}>
          {children}
        </TooltipTrigger>
      )}
      <TooltipContent>{tooltip ?? label}</TooltipContent>
    </Tooltip>
  );
}
