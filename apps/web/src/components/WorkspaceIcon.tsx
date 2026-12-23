import type { ReactNode } from "react";

const PATHS: Record<string, ReactNode> = {
  overview: (
    <>
      <rect x="3" y="3" width="7" height="7" rx="1.2" />
      <rect x="14" y="3" width="7" height="7" rx="1.2" />
      <rect x="3" y="14" width="7" height="7" rx="1.2" />
      <rect x="14" y="14" width="7" height="7" rx="1.2" />
    </>
  ),
  markets: (
    <>
      <path d="M4 19V5" />
      <path d="M4 19h16" />
      <path d="M8 16v-5" />
      <path d="M12 16V8" />
      <path d="M16 16v-3" />
      <path d="M20 16V6" />
    </>
  ),
  market: (
    <>
      <path d="M7 4v4" />
      <rect x="5" y="8" width="4" height="8" rx="1" />
      <path d="M7 16v4" />
      <path d="M17 3v3" />
      <rect x="15" y="6" width="4" height="9" rx="1" />
      <path d="M17 15v5" />
    </>
  ),
  crypto: (
    <>
      <path d="M12 3 3 7.5 12 12l9-4.5L12 3Z" />
      <path d="m3 12 9 4.5 9-4.5" />
      <path d="m3 16.5 9 4.5 9-4.5" />
    </>
  ),
  wallet: (
    <>
      <path d="M3 7a2 2 0 0 1 2-2h13v4" />
      <path d="M3 7v10a2 2 0 0 0 2 2h14a1 1 0 0 0 1-1v-3" />
      <path d="M21 10h-5a2 2 0 0 0 0 4h5v-4Z" />
    </>
  ),
  quant: (
    <>
      <path d="M18 5H6l6 7-6 7h12" />
      <path d="M14 9h4" />
      <path d="M14 15h4" />
    </>
  ),
  visuals: (
    <>
      <path d="M12 3a9 9 0 1 0 9 9h-9V3Z" />
      <path d="M15 3.5A9 9 0 0 1 20.5 9H15V3.5Z" />
    </>
  ),
  research: (
    <>
      <path d="M6 3h9l3 3v15H6V3Z" />
      <path d="M15 3v3h3" />
      <path d="M9 12h6" />
      <path d="M9 16h6" />
    </>
  ),
  news: (
    <>
      <path d="M4 5h13v14H4z" />
      <path d="M17 9h3v8a2 2 0 0 1-2 2h-1" />
      <path d="M7 9h7" />
      <path d="M7 12h7" />
      <path d="M7 15h4" />
    </>
  ),
  learn: (
    <>
      <path d="M3 6 12 3l9 3-9 3-9-3Z" />
      <path d="M7 9.5V15c0 1.2 2.2 2.5 5 2.5s5-1.3 5-2.5V9.5" />
      <path d="M21 7v6" />
    </>
  ),
};

export default function WorkspaceIcon({
  id,
  className = "",
}: {
  id: string;
  className?: string;
}) {
  const path = PATHS[id] ?? PATHS.overview;
  return (
    <svg
      className={`ws-icon ${className}`.trim()}
      viewBox="0 0 24 24"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {path}
    </svg>
  );
}
