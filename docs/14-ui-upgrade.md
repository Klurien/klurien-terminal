# UI upgrade notes

This pass keeps every existing route, API, live data source, chart, provenance
field, wallet flow, execution gate and safety string intact while improving
readability and small-screen usability.

## Styling layers

`apps/web/src/app/layout.tsx` imports three stylesheets in order:

1. `globals.css` — legacy terminal theme and component styles.
2. `ux-polish.css` — shared design tokens and the earlier polish pass.
3. `ux-upgrade.css` — final override layer for the type floor, touch targets,
   responsive workspace navigation and dialog controls.

Keeping the new rules in `ux-upgrade.css` avoids editing the 25k-line legacy
stylesheet and makes the override order explicit.

## Responsive behavior

- The top-bar menu button stays first at every width and grows to a 42px target
  on phones.
- Workspace tabs are a single horizontally scrollable row. On phones the strip
  stays visible and includes a Learn tab; the desktop-only overflow menu is
  hidden.
- The Overview hero becomes a compact 2×2 grid on phones.
- Markets quick segments (All / Gainers / Losers) stay visible while detailed
  filters collapse behind a Filters button below 980px.
- News publisher/topic filters collapse behind a Filters button below 980px.
- Learn replaces its lesson rail with a select picker below 980px.
- Visuals replaces the long family/definition tray with a select picker below
  980px and collapses the method notes into a disclosure.
- Crypto venue rows keep venue, pair, last price and status on narrow screens.
- Wallet tabs scroll horizontally; onboarding and deposit operator details are
  disclosures.

## Status vocabulary

User-facing status labels use one vocabulary: `LIVE`, `DELAYED`, `STALE`,
`DEGRADED`, `UNAVAILABLE` and `REPLAY`. The status bar combines API and
database health into `Platform LIVE / DEGRADED / UNAVAILABLE`, keeps provider
detail in the tooltip, and shows the UTC clock.

## Verification

```bash
cd apps/web
npm run lint
npx tsc --noEmit
npm run build
```

A lightweight Playwright layout audit at 1440, 1280, 1024, 768 and 390px
confirmed no horizontal page overflow, the menu button first at every width,
scrollable workspace tabs, the UTC clock, and the 2×2 mobile Overview hero.
