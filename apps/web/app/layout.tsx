import "@ui-sdk/core/web.css";
import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = { title: "Furtherwork" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="site-header">
          <Link className="brand" href="/">
            Furtherwork
          </Link>
          <nav className="site-nav" aria-label="Primary">
            <Link href="/">Questions</Link>
            <Link href="/projects">Projects</Link>
            <Link href="/work">Work</Link>
            <Link href="/reviews">Reviews</Link>
            <Link href="/search">Search</Link>
            <Link href="/agents">Agents</Link>
            <Link href="/transfer">Transfer</Link>
            <Link href="/inbox">Inbox</Link>
            <Link href="/account">Account</Link>
          </nav>
        </header>
        <main className="container">{children}</main>
      </body>
    </html>
  );
}
