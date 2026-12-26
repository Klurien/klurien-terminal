import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";

import "./globals.css";
import "./ux-polish.css";
import "./ux-upgrade.css";

export const metadata: Metadata = {
  title: "KLURIEN TERMINAL — Crypto Intelligence",
  description:
    "A provenance-first crypto terminal: multi-venue spot books, perpetual context, OHLCV charting and reproducible quantitative research.",
  applicationName: "Klurien Terminal",
  authors: [{ name: "Klurien" }],
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  colorScheme: "dark",
  themeColor: "#0d0d0d",
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className="h-full">
      <body className="min-h-full">{children}</body>
    </html>
  );
}
