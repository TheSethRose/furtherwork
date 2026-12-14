"use client";

import {
  Drawer,
  DrawerBackdrop,
  DrawerClose,
  DrawerContent,
  DrawerTitle,
  DrawerTrigger,
} from "@ui-sdk/react/drawer";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import {
  AccountIcon,
  AgentsIcon,
  InboxIcon,
  MenuIcon,
  ProjectsIcon,
  QuestionIcon,
  ReviewsIcon,
  SearchIcon,
  TransferIcon,
  WorkIcon,
} from "./icons";

const GROUPS = [
  {
    label: "Research",
    links: [
      { href: "/", label: "Questions", Icon: QuestionIcon },
      { href: "/projects", label: "Projects", Icon: ProjectsIcon },
      { href: "/search", label: "Search", Icon: SearchIcon },
    ],
  },
  {
    label: "Workflow",
    links: [
      { href: "/work", label: "Work", Icon: WorkIcon },
      { href: "/reviews", label: "Reviews", Icon: ReviewsIcon },
      { href: "/inbox", label: "Inbox", Icon: InboxIcon },
    ],
  },
  {
    label: "Admin",
    links: [
      { href: "/agents", label: "Agents", Icon: AgentsIcon },
      { href: "/transfer", label: "Import and export", Icon: TransferIcon },
    ],
  },
  {
    label: null,
    links: [{ href: "/account", label: "Account", Icon: AccountIcon }],
  },
];

function isCurrent(pathname: string, href: string): boolean {
  if (href === "/") return pathname === "/";
  return pathname === href || pathname.startsWith(`${href}/`);
}

export function PrimaryNav({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname();
  return (
    <nav className="site-nav" aria-label="Primary">
      {GROUPS.map((group) => (
        <div className="nav-group" key={group.label ?? "account"}>
          {group.label === null ? null : (
            <p className="eyebrow">{group.label}</p>
          )}
          {group.links.map(({ href, label, Icon }) => (
            <Link
              key={href}
              href={href}
              aria-current={isCurrent(pathname, href) ? "page" : undefined}
              onClick={() => onNavigate?.()}
            >
              <Icon />
              {label}
            </Link>
          ))}
        </div>
      ))}
    </nav>
  );
}

export function MobileMenu() {
  const [open, setOpen] = useState(false);
  return (
    <Drawer open={open} onOpenChange={setOpen} side="left" preventEdgeSwipe>
      <DrawerTrigger className="menu-trigger">
        <MenuIcon />
        Menu
      </DrawerTrigger>
      <DrawerBackdrop />
      <DrawerContent className="menu-drawer">
        <div className="menu-drawer-head">
          <DrawerTitle>Menu</DrawerTitle>
          <DrawerClose className="btn-ghost">Close</DrawerClose>
        </div>
        <PrimaryNav onNavigate={() => setOpen(false)} />
      </DrawerContent>
    </Drawer>
  );
}
