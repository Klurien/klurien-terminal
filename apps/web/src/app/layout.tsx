import type { Metadata, Viewport } from "next";

import "./globals.css";

export const metadata: Metadata = {
  title: "KLURIEN TERMINAL — Market Intelligence",
  description:
    "A provenance-first market terminal: quotes, OHLCV charting, instrument search and explicit data lineage.",
  applicationName: "Klurien Terminal",
  authors: [{ name: "Klurien" }],
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  colorScheme: "dark",
  themeColor: "#080a0d",
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className="h-full">
      <body className="min-h-full">{children}</body>
    </html>
  );
}
