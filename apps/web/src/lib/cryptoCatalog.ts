import type { CryptoCatalogAsset } from "./types";

const BINANCE_QUOTES: Record<string, number> = { USDT: 0, USDC: 1, FDUSD: 2 };
const STABLE_BASES = new Set([
  "USDT",
  "USDC",
  "FDUSD",
  "TUSD",
  "BUSD",
  "DAI",
  "USDP",
  "USDD",
  "PYUSD",
]);
const FIAT_BASES = new Set([
  "USD",
  "EUR",
  "GBP",
  "JPY",
  "CHF",
  "CAD",
  "AUD",
  "NZD",
  "CNY",
  "INR",
  "KRW",
  "HKD",
  "SGD",
  "SEK",
  "NOK",
  "DKK",
  "PLN",
  "TRY",
  "BRL",
  "MXN",
  "ZAR",
  "NGN",
  "KES",
  "RUB",
  "AED",
  "SAR",
]);
const LEVERAGED_SUFFIXES = ["2L", "2S", "3L", "3S", "5L", "5S"];
const BASE_ALIASES: Record<string, string> = {
  XBT: "BTC",
  XXBT: "BTC",
  XETH: "ETH",
  XXDG: "DOGE",
  XDG: "DOGE",
};

function canonicalBase(raw: unknown): string {
  const base = String(raw ?? "").trim().toUpperCase();
  return BASE_ALIASES[base] ?? base;
}

function eligibleBase(base: string): boolean {
  if (!base || STABLE_BASES.has(base) || FIAT_BASES.has(base)) return false;
  return !LEVERAGED_SUFFIXES.some((suffix) => base.endsWith(suffix));
}

/** Normalize Binance's 18 MB exchangeInfo payload into the same compact shape
 * the API catalog uses. This runs in the browser because Binance blocks the
 * Vercel server region; it does not bypass authentication or rate limits. */
export function normalizeBinanceCatalog(payload: unknown): CryptoCatalogAsset[] {
  const symbols = (payload as { symbols?: unknown })?.symbols;
  if (!Array.isArray(symbols)) return [];
  const best = new Map<string, { rank: number; pair: string; quote: string }>();
  for (const raw of symbols) {
    const item = raw as Record<string, unknown>;
    if (item.status !== "TRADING" || item.isSpotTradingAllowed === false) continue;
    const quote = String(item.quoteAsset ?? "");
    if (!(quote in BINANCE_QUOTES)) continue;
    const base = canonicalBase(item.baseAsset);
    if (!eligibleBase(base)) continue;
    const pair = String(item.symbol ?? "");
    if (!pair) continue;
    const rank = BINANCE_QUOTES[quote];
    const previous = best.get(base);
    if (!previous || rank < previous.rank) best.set(base, { rank, pair, quote });
  }
  return Array.from(best.entries()).map(([base, value]) => ({
    symbol: `${base}-USD`,
    base,
    venues: { binance: { symbol: value.pair, quote: value.quote } },
  }));
}

/** Merge venue mappings without dropping a venue that only one source knows. */
export function mergeCatalogs(
  primary: CryptoCatalogAsset[],
  extra: CryptoCatalogAsset[],
): CryptoCatalogAsset[] {
  const bySymbol = new Map<string, CryptoCatalogAsset>();
  for (const asset of primary) {
    bySymbol.set(asset.symbol, { ...asset, venues: { ...asset.venues } });
  }
  for (const asset of extra) {
    const existing = bySymbol.get(asset.symbol);
    if (existing) {
      existing.venues = { ...existing.venues, ...asset.venues };
    } else {
      bySymbol.set(asset.symbol, { ...asset, venues: { ...asset.venues } });
    }
  }
  return Array.from(bySymbol.values()).sort((a, b) => a.symbol.localeCompare(b.symbol));
}
