export interface WorkspaceNavItem {
  id: string;
  label: string;
  description: string;
  group: "market" | "account" | "analysis" | "reading";
}

/**
 * One navigation map shared by the desktop tab strip and the side drawer, so
 * a page can never exist in one and be missing from the other.
 */
export const WORKSPACE_NAV: WorkspaceNavItem[] = [
  {
    id: "overview",
    label: "Overview",
    description: "Global aggregates, narratives and movers",
    group: "market",
  },
  {
    id: "markets",
    label: "Markets",
    description: "Rank, search and open the crypto universe",
    group: "market",
  },
  {
    id: "market",
    label: "Trading",
    description: "Chart, order ticket, positions and activity",
    group: "market",
  },
  {
    id: "crypto",
    label: "Crypto Desk",
    description: "Cross-venue books and market structure",
    group: "market",
  },
  {
    id: "wallet",
    label: "Wallet",
    description: "Public addresses, balances and custody",
    group: "account",
  },
  {
    id: "quant",
    label: "Quant Lab",
    description: "Reproducible statistics, risk and backtests",
    group: "analysis",
  },
  {
    id: "visuals",
    label: "Visuals",
    description: "Every visual type for the active pair",
    group: "analysis",
  },
  {
    id: "research",
    label: "Research",
    description: "Saved research runs and snapshots",
    group: "analysis",
  },
  {
    id: "news",
    label: "News",
    description: "Publisher headlines with source lineage",
    group: "reading",
  },
  {
    id: "learn",
    label: "Learn",
    description: "How the terminal and its data policies work",
    group: "reading",
  },
];

export const PRIMARY_WORKSPACE_NAV = WORKSPACE_NAV.filter((item) => item.id !== "learn");

export function workspaceLabel(id: string): string {
  return WORKSPACE_NAV.find((item) => item.id === id)?.label ?? "Workspace";
}
