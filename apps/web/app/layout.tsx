import "@ui-sdk/core/web.css";
import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { MobileMenu, PrimaryNav } from "../components/app-nav";
import "./globals.css";
import "./kit.css";

export const metadata: Metadata = { title: "Furtherwork" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <a className="skip-link" href="#main">
          Skip to content
        </a>
        <header className="site-header">
          <Link className="brand" href="/">
            <span className="brand-mark" aria-hidden="true" />
            Furtherwork
          </Link>
          <PrimaryNav />
          <MobileMenu />
        </header>
        <main className="container" id="main" tabIndex={-1}>
          {children}
        </main>
      </body>
    </html>
  );
}
