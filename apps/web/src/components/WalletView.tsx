"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { ApiError, api } from "@/lib/api";
import { formatCompact, formatPrice, formatUtc } from "@/lib/format";
import { usePersistentState } from "@/lib/hooks";
import type { WalletLink } from "@/lib/types";
import { getEmbeddedWalletProvider } from "@/lib/embeddedWallet";
import {
  getBrowserWallet,
  getConnectedWallet,
  personalSign,
  setWalletSourcePreference,
  shortAddress,
} from "@/lib/wallet";
import AddressQr from "./AddressQr";
import EmbeddedWalletPanel from "./EmbeddedWalletPanel";

interface HyperliquidPosition {
  coin: string;
  szi: string;
  entryPx: string | null;
  positionValue: string;
  unrealizedPnl: string;
  returnOnEquity: string;
  leverage: { type: string; value: number };
  liquidationPx: string | null;
  marginUsed: string;
}

interface ClearinghouseState {
  marginSummary: {
    accountValue: string;
    totalNtlPos: string;
    totalRawUsd: string;
    totalMarginUsed: string;
  };
  crossMarginSummary: {
    accountValue: string;
    totalMarginUsed: string;
  };
  crossMaintenanceMarginUsed: string;
  withdrawable: string;
  assetPositions: Array<{ type: string; position: HyperliquidPosition }>;
  time: number;
}

interface OpenOrder {
  coin: string;
  limitPx: string;
  oid: number;
  side: string;
  sz: string;
  timestamp: number;
}

interface UserFill {
  coin: string;
  closedPnl: string;
  dir: string;
  px: string;
  side: string;
  sz: string;
  time: number;
  fee: string;
}

interface WalletSnapshot {
  key: string;
  state: ClearinghouseState | null;
  orders: OpenOrder[];
  fills: UserFill[];
  error: string | null;
}

type InspectorNetwork = "mainnet" | "testnet";

const INFO_ENDPOINTS: Record<InspectorNetwork, string> = {
  mainnet: "https://api.hyperliquid.xyz/info",
  testnet: "https://api.hyperliquid-testnet.xyz/info",
};

const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;

async function postInfo<T>(url: string, body: unknown, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) throw new Error(`Hyperliquid HTTP ${response.status}`);
  return (await response.json()) as T;
}

function number(value: string | number | null | undefined): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function money(value: string | number | null | undefined): string {
  const parsed = number(value);
  return parsed == null ? "—" : `$${formatCompact(parsed)}`;
}

function sideLabel(side: string): string {
  return side === "B" ? "Buy" : side === "A" ? "Sell" : side;
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "Unknown error";
}

interface WalletViewProps {
  signedIn: boolean;
  onRequestSignIn: () => void;
}

type OnchainChain = "ethereum" | "base" | "optimism" | "polygon";

const ONCHAIN_CHAINS: Array<{
  id: OnchainChain;
  label: string;
  native: string;
  rpc?: string;
  explorer: string;
}> = [
  { id: "ethereum", label: "Ethereum", native: "ETH", explorer: "https://etherscan.io" },
  {
    id: "base",
    label: "Base",
    native: "ETH",
    rpc: "https://mainnet.base.org",
    explorer: "https://basescan.org",
  },
  {
    id: "optimism",
    label: "Optimism",
    native: "ETH",
    rpc: "https://mainnet.optimism.io",
    explorer: "https://optimistic.etherscan.io",
  },
  {
    id: "polygon",
    label: "Polygon",
    native: "POL",
    rpc: "https://polygon-rpc.com",
    explorer: "https://polygonscan.com",
  },
];

// Browser-wallet chain ids mapped onto the networks this reader can index.
const CHAIN_ID_TO_ONCHAIN: Record<number, OnchainChain> = {
  1: "ethereum",
  8453: "base",
  10: "optimism",
  137: "polygon",
};

type HoldingFlag = "thin" | "spam";

interface OnchainHolding {
  key: string;
  symbol: string;
  name: string;
  amount: number;
  rate: number | null;
  value: number | null;
  /** Risk flags that exclude a priced token from the liquid estimate. */
  flags?: HoldingFlag[];
  tokenAddress?: string | null;
  holders?: number | null;
  /** Token 24h DEX volume in USD as reported by Ethplorer. */
  volume24h?: number | null;
  marketCapUsd?: number | null;
}

// Unsolicited airdrops commonly put a URL, ticker domain or "claim" wording
// in the token name/symbol. This only labels the row; it never hides it from
// the explorer link or the token count.
const SPAM_NAME_PATTERN =
  /(https?:\/\/|www\.|t\.me\/|\.(?:com|io|xyz|org|net|app|finance|site|online|top|club|pro|info|lol|cc)\b|claim|airdrop|reward|giveaway|bonus|prize|winner|eligible|voucher|redeem|visit|connect\s+wallet|promo)/i;

function classifyToken(
  name: string,
  symbol: string,
  value: number | null,
  volume24h: number | null,
): HoldingFlag[] {
  const flags: HoldingFlag[] = [];
  if (SPAM_NAME_PATTERN.test(`${name} ${symbol}`)) flags.push("spam");
  // A position worth more than half of the token's entire 24h DEX volume, or
  // a token trading under $5k a day, cannot be sold at the quoted price. It
  // is shown and labelled, but kept out of the "liquid" headline estimate.
  if (
    value != null &&
    value > 0 &&
    volume24h != null &&
    (volume24h < 5_000 || value > volume24h * 0.5)
  ) {
    flags.push("thin");
  }
  return flags;
}

function flagLabel(flag: HoldingFlag): string {
  return flag === "thin" ? "Thin market" : "Possible spam";
}

function flagTitle(holding: OnchainHolding): string {
  const parts: string[] = [];
  if (holding.flags?.includes("spam")) {
    parts.push("Token name or ticker matches unsolicited-airdrop wording.");
  }
  if (holding.flags?.includes("thin")) {
    parts.push(
      `24h DEX volume ${holding.volume24h != null ? `$${formatCompact(holding.volume24h)}` : "unknown"} ` +
        `vs estimated position ${holding.value != null ? `$${formatCompact(holding.value)}` : "unknown"}. ` +
        "The quoted price may not be realizable for a position this size.",
    );
  }
  return parts.join(" ");
}

interface OnchainTransfer {
  hash: string;
  timestamp: number | null;
  type: string;
  symbol: string;
  amount: number;
  direction: "in" | "out";
  counterparty: string | null;
}

interface OnchainResult {
  chain: OnchainChain;
  chainLabel: string;
  nativeSymbol: string;
  native: OnchainHolding;
  tokens: OnchainHolding[];
  transfers: OnchainTransfer[];
  /** Liquid estimate: native value plus priced tokens without risk flags. */
  totalUsd: number | null;
  /** Quoted value of tokens flagged as thin-market or spam-pattern. */
  excludedUsd: number;
  excludedCount: number;
  unpricedCount: number;
  address: string;
  block: number | null;
  explorer: string;
  source: string;
  indexed: boolean;
}

function shortHash(hash: string): string {
  return hash.length > 18 ? `${hash.slice(0, 10)}…${hash.slice(-6)}` : hash;
}

function tokenAmount(raw: string | number, decimals: number): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) return 0;
  return value / 10 ** (Number.isFinite(decimals) ? decimals : 18);
}

function holdingDisplay(amount: number): string {
  if (!Number.isFinite(amount)) return "—";
  if (amount === 0) return "0";
  if (amount >= 1_000_000) return formatCompact(amount);
  if (amount >= 1) return amount.toLocaleString("en-US", { maximumFractionDigits: 4 });
  return amount.toPrecision(4);
}

function OnchainPortfolio({ defaultAddress }: { defaultAddress: string }) {
  const [addressInput, setAddressInput] = useState(defaultAddress);
  const [chain, setChain] = useState<OnchainChain>("ethereum");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [walletNotice, setWalletNotice] = useState<string | null>(null);
  const [hasProvider, setHasProvider] = useState(false);
  const [result, setResult] = useState<OnchainResult | null>(null);
  const [showFlagged, setShowFlagged] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const autoReadRef = useRef("");

  useEffect(() => {
    if (defaultAddress) setAddressInput(defaultAddress);
  }, [defaultAddress]);

  useEffect(() => {
    setHasProvider(typeof window !== "undefined" && Boolean(window.ethereum));
  }, []);

  const readOnchainFor = useCallback(async (rawAddress: string, targetChain: OnchainChain) => {
    const address = rawAddress.trim();
    if (!ADDRESS_RE.test(address)) {
      setError("Enter a public 0x address with 40 hexadecimal characters.");
      return;
    }
    const config = ONCHAIN_CHAINS.find((item) => item.id === targetChain);
    if (!config) return;
    setLoading(true);
    setError(null);
    setResult(null);
    setShowFlagged(false);
    setShowAll(false);
    try {
      if (targetChain === "ethereum") {
        const [infoResponse, historyResponse] = await Promise.all([
          fetch(`https://api.ethplorer.io/getAddressInfo/${address}?apiKey=freekey`),
          fetch(`https://api.ethplorer.io/getAddressHistory/${address}?apiKey=freekey&type=txs`),
        ]);
        if (!infoResponse.ok) {
          throw new Error(
            infoResponse.status === 429
              ? "Ethplorer rate limit reached (HTTP 429). Wait a moment and try again, or read Base, Optimism or Polygon for the native balance."
              : `Ethplorer returned HTTP ${infoResponse.status}.`,
          );
        }
        const info = await infoResponse.json();
        if (info.error) throw new Error(info.error.message ?? "Ethplorer rejected the request.");
        const historyLimited = historyResponse.status === 429;
        const history = historyResponse.ok ? await historyResponse.json() : { operations: [] };

        const ethRate = Number(info.ETH?.price?.rate);
        const eth: OnchainHolding = {
          key: "native",
          symbol: "ETH",
          name: "Ether",
          amount: Number(info.ETH?.balance ?? 0),
          rate: Number.isFinite(ethRate) ? ethRate : null,
          value: Number.isFinite(ethRate) ? Number(info.ETH?.balance ?? 0) * ethRate : null,
          flags: [],
        };
        const tokens: OnchainHolding[] = (info.tokens ?? [])
          .map((item: { tokenInfo?: Record<string, unknown>; balance?: string }) => {
            const tokenInfo = (item.tokenInfo ?? {}) as Record<string, unknown>;
            const price = tokenInfo.price as
              | { rate?: number; volume24h?: number; marketCapUsd?: number }
              | false
              | undefined;
            const priceInfo = price && typeof price === "object" ? price : null;
            const rateValue = Number(priceInfo?.rate);
            const rate =
              priceInfo && Number.isFinite(rateValue) && rateValue > 0 ? rateValue : null;
            const volumeValue = Number(priceInfo?.volume24h);
            const volume24h =
              priceInfo && priceInfo.volume24h != null && Number.isFinite(volumeValue)
                ? volumeValue
                : null;
            const mcapValue = Number(priceInfo?.marketCapUsd);
            const marketCapUsd =
              priceInfo && priceInfo.marketCapUsd != null && Number.isFinite(mcapValue)
                ? mcapValue
                : null;
            const amount = tokenAmount(item.balance ?? 0, Number(tokenInfo.decimals ?? 18));
            const value = rate != null ? amount * rate : null;
            const symbol = String(tokenInfo.symbol ?? "?");
            const name = String(tokenInfo.name ?? "");
            const rawAddress =
              typeof tokenInfo.address === "string" && ADDRESS_RE.test(tokenInfo.address)
                ? tokenInfo.address
                : null;
            const holdersValue =
              tokenInfo.holdersCount != null ? Number(tokenInfo.holdersCount) : NaN;
            return {
              key: rawAddress ?? `${symbol}-${name}-${String(item.balance ?? "0")}`,
              symbol,
              name,
              amount,
              rate,
              value,
              flags: classifyToken(name, symbol, value, volume24h),
              tokenAddress: rawAddress,
              holders: Number.isFinite(holdersValue) ? holdersValue : null,
              volume24h,
              marketCapUsd,
            };
          })
          .filter((item: OnchainHolding) => item.amount > 0)
          .sort((left: OnchainHolding, right: OnchainHolding) => (right.value ?? 0) - (left.value ?? 0));

        const transfers: OnchainTransfer[] = (history.operations ?? [])
          .slice(0, 12)
          .map(
            (operation: {
              transactionHash?: string;
              timestamp?: string;
              type?: string;
              value?: string;
              from?: string;
              to?: string;
              tokenInfo?: Record<string, unknown>;
            }) => {
              const tokenInfo = operation.tokenInfo ?? {};
              const outgoing =
                (operation.from ?? "").toLowerCase() === address.toLowerCase();
              return {
                hash: operation.transactionHash ?? "",
                timestamp: operation.timestamp ? Number(operation.timestamp) * 1000 : null,
                type: operation.type ?? "transfer",
                symbol: String(tokenInfo.symbol ?? "ETH"),
                amount: tokenAmount(
                  operation.value ?? 0,
                  Number(tokenInfo.decimals ?? 18),
                ),
                direction: outgoing ? ("out" as const) : ("in" as const),
                counterparty: outgoing ? (operation.to ?? null) : (operation.from ?? null),
              };
            },
          )
          .filter((item: OnchainTransfer) => item.hash);

        const flagged = tokens.filter((item) => (item.flags?.length ?? 0) > 0);
        const includedValues = [
          eth.value,
          ...tokens
            .filter((item) => (item.flags?.length ?? 0) === 0)
            .map((item) => item.value),
        ].filter((value): value is number => value != null);
        const excludedValues = flagged
          .map((item) => item.value)
          .filter((value): value is number => value != null);
        setResult({
          chain: targetChain,
          chainLabel: config.label,
          nativeSymbol: config.native,
          native: eth,
          tokens,
          transfers,
          totalUsd:
            includedValues.length > 0
              ? includedValues.reduce((sum, value) => sum + value, 0)
              : null,
          excludedUsd: excludedValues.reduce((sum, value) => sum + value, 0),
          excludedCount: flagged.length,
          unpricedCount: tokens.filter((item) => item.value == null).length,
          address,
          block: null,
          explorer: config.explorer,
          source:
            "Ethplorer public API (Ethereum) · prices are third-party estimates · liquid estimate excludes unverified thin-market and spam-pattern tokens" +
            (tokens.length >= 100 ? " · first 100 token balances only" : "") +
            (historyLimited ? " · transfer history rate-limited (HTTP 429)" : ""),
          indexed: true,
        });
      } else {
        if (!config.rpc) throw new Error("No public RPC is configured for this chain.");
        const call = async (method: string, params: unknown[]) => {
          const response = await fetch(config.rpc as string, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          });
          if (!response.ok) {
            throw new Error(
              response.status === 429
                ? `${config.label} RPC rate limit reached (HTTP 429). Wait a moment and try again.`
                : `${config.label} RPC returned HTTP ${response.status}.`,
            );
          }
          const payload = await response.json();
          if (payload.error) throw new Error(payload.error.message ?? `${method} failed.`);
          return payload.result as string;
        };
        const [balanceHex, blockHex] = await Promise.all([
          call("eth_getBalance", [address, "latest"]),
          call("eth_blockNumber", []),
        ]);
        const amount = Number.parseInt(balanceHex, 16) / 1e18;
        // The RPC returns the native balance only. A live USD estimate comes
        // from the terminal's own quote service and is optional: if that quote
        // fails the balance is still shown, unpriced and labelled as such.
        let rate: number | null = null;
        const quoteSymbol = `${config.native}-USD`;
        for (let attempt = 0; attempt < 2 && rate == null; attempt += 1) {
          try {
            const quoteResponse = await api.cryptoQuotes([quoteSymbol]);
            const matched = quoteResponse.data.quotes.find(
              (item) => item.data.symbol.toUpperCase() === quoteSymbol,
            );
            if (matched && Number.isFinite(matched.data.price) && matched.data.price > 0) {
              rate = matched.data.price;
            }
          } catch {
            rate = null;
          }
          // Public aggregators occasionally throttle; one short retry avoids
          // showing an unpriced balance on a transient error.
          if (rate == null && attempt === 0) {
            await new Promise((resolve) => setTimeout(resolve, 900));
          }
        }
        const native: OnchainHolding = {
          key: "native",
          symbol: config.native,
          name: `${config.native} on ${config.label}`,
          amount,
          rate,
          value: rate != null ? amount * rate : null,
          flags: [],
        };
        setResult({
          chain: targetChain,
          chainLabel: config.label,
          nativeSymbol: config.native,
          native,
          tokens: [],
          transfers: [],
          totalUsd: native.value,
          excludedUsd: 0,
          excludedCount: 0,
          unpricedCount: 0,
          address,
          block: Number.parseInt(blockHex, 16),
          explorer: config.explorer,
          source: `Public ${config.label} JSON-RPC · native balance${
            rate != null ? " · USD quote via CoinGecko" : " · no price available"
          }`,
          indexed: false,
        });
      }
    } catch (caught) {
      const raw = caught instanceof Error ? caught.message : "Could not read on-chain data.";
      setError(
        /failed to fetch|networkerror|load failed/i.test(raw)
          ? "Network request failed. Ethplorer or the public RPC may be blocked by the browser or temporarily unreachable."
          : raw,
      );
    } finally {
      setLoading(false);
    }
  }, []);

  // When a wallet address is already loaded (persisted or linked), show its
  // real Ethereum portfolio without making the user press Read again.
  useEffect(() => {
    if (autoReadRef.current || !ADDRESS_RE.test(defaultAddress)) return;
    autoReadRef.current = defaultAddress;
    void readOnchainFor(defaultAddress, "ethereum");
  }, [defaultAddress, readOnchainFor]);

  const readOnchain = () => {
    setWalletNotice(null);
    void readOnchainFor(addressInput, chain);
  };

  const connectWallet = async () => {
    setWalletNotice(null);
    try {
      const provider = getBrowserWallet();
      const { address: account, chainId } = await getConnectedWallet(provider, true);
      const mapped = CHAIN_ID_TO_ONCHAIN[chainId];
      const targetChain = mapped ?? chain;
      setAddressInput(account);
      setChain(targetChain);
      await readOnchainFor(account, targetChain);
      if (!mapped) {
        const targetLabel =
          ONCHAIN_CHAINS.find((item) => item.id === targetChain)?.label ?? targetChain;
        setWalletNotice(
          `Your wallet is on ${chainLabel(chainId)}, which this reader does not index. ` +
            `Read ${targetLabel} for the same public address; change Network to switch.`,
        );
      }
    } catch (caught) {
      const raw = caught instanceof Error ? caught.message : "Could not read the browser wallet.";
      const code = (caught as { code?: unknown } | null)?.code;
      setWalletNotice(
        code === 4001 || /reject|denied/i.test(raw)
          ? "Wallet request declined. No account was shared and nothing was signed."
          : raw,
      );
    }
  };

  const holdingRows = result
    ? [result.native, ...result.tokens].filter(
        (holding) => showFlagged || (holding.flags?.length ?? 0) === 0,
      )
    : [];
  const visibleHoldings = showAll ? holdingRows : holdingRows.slice(0, 20);

  return (
    <section className="wallet-section" aria-label="On-chain portfolio">
      <div className="wallet-section-head">
        <h3>On-chain portfolio</h3>
        <span className="wallet-chip">Read-only · no signature</span>
      </div>
      <p className="wallet-lead">
        Read any public EVM address directly from your browser. No Klurien server sees a key and it never
        signs a transaction here.
      </p>

      <div className="onchain-controls">
        <label>
          <span>Public address</span>
          <input
            value={addressInput}
            onChange={(event) => setAddressInput(event.target.value.trim())}
            placeholder="0x…"
            spellCheck={false}
            maxLength={42}
          />
        </label>
        <label>
          <span>Network</span>
          <select
            value={chain}
            onChange={(event) => {
              setChain(event.target.value as OnchainChain);
              setResult(null);
              setError(null);
              setShowFlagged(false);
              setShowAll(false);
            }}
          >
            {ONCHAIN_CHAINS.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
        <button className="workspace-action" onClick={readOnchain} disabled={loading}>
          {loading ? "Reading…" : "Read on-chain"}
        </button>
        <button
          type="button"
          className="workspace-action"
          onClick={() => void connectWallet()}
          disabled={loading}
          title={
            hasProvider
              ? "Read the active account from your browser wallet. No signature is requested."
              : "No EIP-1193 browser wallet detected in this browser"
          }
        >
          Use browser wallet
        </button>
      </div>
      {walletNotice ? (
        <p className="onchain-notice" role="status">
          {walletNotice}
        </p>
      ) : null}
      <p className="onchain-note">
        Requests go from your browser to Ethplorer or the public RPC. Token indexing and history
        are available on Ethereum; Base, Optimism and Polygon return the native balance with a
        live USD quote from Klurien&apos;s quote service. Using a browser wallet shares only its
        public address, never a key or signature.
      </p>

      {error ? (
        <div className="overview-error" role="alert">
          <b>On-chain read failed</b>
          <span>{error}</span>
        </div>
      ) : null}

      {!result && !error && !loading ? (
        <div className="wallet-empty">
          <b className="inline-kicker">No on-chain data loaded</b>
          <p>
            Enter a public address and press Read on-chain. Balances are real chain reads; nothing
            is simulated.
          </p>
        </div>
      ) : null}

      {result ? (
        <>
          <div className="wallet-summary">
            <div className="wallet-summary-primary">
              <span className="wallet-summary-label">
                {result.indexed ? "Estimated liquid value" : "Estimated value"} ·{" "}
                {result.chainLabel}
              </span>
              <b>{result.totalUsd != null ? `$${formatCompact(result.totalUsd)}` : "—"}</b>
              <span className="wallet-summary-change">
                {result.totalUsd != null
                  ? result.indexed
                    ? result.excludedCount > 0
                      ? `Native + liquid tokens · excludes ${result.excludedCount} unverified`
                      : "Native + liquid token values"
                    : "Native balance × live USD quote"
                  : "Balance only · no live USD quote"}
              </span>
              <small>{result.source}</small>
            </div>
            <div className="wallet-summary-grid">
              <div className="wallet-summary-cell">
                <span>{result.nativeSymbol} balance</span>
                <b>{holdingDisplay(result.native.amount)}</b>
              </div>
              {result.indexed ? (
                <>
                  <div className="wallet-summary-cell">
                    <span>Tokens</span>
                    <b>{result.tokens.length}</b>
                  </div>
                  <div className="wallet-summary-cell">
                    <span>Transfers</span>
                    <b>{result.transfers.length}</b>
                  </div>
                </>
              ) : (
                <>
                  <div className="wallet-summary-cell">
                    <span>Price</span>
                    <b>
                      {result.native.rate != null
                        ? `$${formatPrice(result.native.rate, "price")}`
                        : "—"}
                    </b>
                  </div>
                  <div className="wallet-summary-cell">
                    <span>Value</span>
                    <b>
                      {result.native.value != null
                        ? `$${formatCompact(result.native.value)}`
                        : "—"}
                    </b>
                  </div>
                </>
              )}
              <div className="wallet-summary-cell">
                <span>Block</span>
                <b>{result.block != null ? result.block.toLocaleString("en-US") : "latest"}</b>
              </div>
              <div className="wallet-summary-cell">
                <span>Network</span>
                <b>{result.chainLabel}</b>
              </div>
            </div>
          </div>

          {!result.indexed && result.native.rate == null ? (
            <p className="onchain-notice" role="status">
              Live USD quote unavailable — showing the {result.nativeSymbol} balance without a
              dollar value. This is not a zero balance; retry in a moment for an estimate.
            </p>
          ) : null}

          <p className="onchain-address">
            <span>Public address</span>
            <code>{result.address}</code>
            <a
              href={`${result.explorer}/address/${result.address}`}
              target="_blank"
              rel="noreferrer noopener"
            >
              Explorer ↗
            </a>
          </p>

          {result.indexed && result.excludedCount > 0 ? (
            <div className="onchain-flagged" role="note">
              <div>
                <b>
                  {result.excludedCount} unverified token
                  {result.excludedCount === 1 ? "" : "s"} excluded from the liquid estimate
                  {result.excludedUsd > 0
                    ? ` ($${formatCompact(result.excludedUsd)} quoted)`
                    : ""}
                </b>
                <span>
                  Treated as unverified when 24h DEX volume is under $5k or below half the
                  position value (thin market), or the name matches unsolicited-spam wording.
                  Show them to inspect quoted values, which may not be realizable.
                </span>
              </div>
              <button
                type="button"
                className="workspace-action"
                aria-pressed={showFlagged}
                onClick={() => setShowFlagged((value) => !value)}
              >
                {showFlagged ? "Hide unverified" : `Show unverified (${result.excludedCount})`}
              </button>
            </div>
          ) : null}

          {result.indexed ? (
            <>
              <div className="market-table-wrap">
                <table className="market-table">
                  <thead>
                    <tr>
                      <th>Asset</th>
                      <th className="is-numeric">Amount</th>
                      <th className="is-numeric">Price</th>
                      <th className="is-numeric">Value</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleHoldings.map((holding) => {
                      const flagged = (holding.flags?.length ?? 0) > 0;
                      const explorerHref = holding.tokenAddress
                        ? `${result.explorer}/token/${holding.tokenAddress}`
                        : `${result.explorer}/address/${result.address}`;
                      return (
                        <tr
                          className={`market-row ${flagged ? "is-flagged" : ""}`}
                          key={holding.key}
                        >
                          <td>
                            <a
                              className="onchain-asset-link"
                              href={explorerHref}
                              target="_blank"
                              rel="noreferrer noopener"
                              title={
                                holding.tokenAddress
                                  ? `Open ${holding.symbol} contract on the explorer`
                                  : "Open the address on the explorer"
                              }
                            >
                              <b>{holding.symbol}</b> <span aria-hidden="true">↗</span>
                            </a>{" "}
                            <small className="onchain-name">{holding.name}</small>
                            {(holding.flags ?? []).map((flag) => (
                              <span
                                className={`onchain-flag is-${flag}`}
                                key={flag}
                                title={flagTitle(holding)}
                              >
                                {flagLabel(flag)}
                              </span>
                            ))}
                            {holding.value == null && holding.key !== "native" ? (
                              <span
                                className="onchain-flag is-unpriced"
                                title="No third-party price reported; value unavailable."
                              >
                                Unpriced
                              </span>
                            ) : null}
                          </td>
                          <td className="is-numeric">{holdingDisplay(holding.amount)}</td>
                          <td className="is-numeric">
                            {holding.rate != null
                              ? `$${formatPrice(holding.rate, "price")}`
                              : "unpriced"}
                          </td>
                          <td className="is-numeric">
                            {holding.value != null ? `$${formatCompact(holding.value)}` : "—"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="onchain-table-foot">
                <p className="onchain-note">
                  {holdingRows.length > 20 && !showAll
                    ? `Showing 20 of ${holdingRows.length} assets by estimated value.`
                    : `Showing ${holdingRows.length} asset${holdingRows.length === 1 ? "" : "s"}.`}
                  {!showFlagged && result.excludedCount > 0
                    ? ` ${result.excludedCount} unverified token${
                        result.excludedCount === 1 ? "" : "s"
                      } hidden.`
                    : ""}
                  {result.unpricedCount > 0
                    ? ` ${result.unpricedCount} token${
                        result.unpricedCount === 1 ? "" : "s"
                      } unpriced.`
                    : ""}
                </p>
                {holdingRows.length > 20 ? (
                  <button
                    type="button"
                    className="workspace-action"
                    aria-expanded={showAll}
                    onClick={() => setShowAll((value) => !value)}
                  >
                    {showAll ? "Show top 20" : `Show all (${holdingRows.length})`}
                  </button>
                ) : null}
              </div>
            </>
          ) : (
            <>
              <div className="market-table-wrap">
                <table className="market-table">
                  <thead>
                    <tr>
                      <th>Asset</th>
                      <th className="is-numeric">Amount</th>
                      <th className="is-numeric">Price</th>
                      <th className="is-numeric">Value</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr className="market-row">
                      <td>
                        <a
                          className="onchain-asset-link"
                          href={`${result.explorer}/address/${result.address}`}
                          target="_blank"
                          rel="noreferrer noopener"
                        >
                          <b>{result.native.symbol}</b> <span aria-hidden="true">↗</span>
                        </a>{" "}
                        <small className="onchain-name">{result.native.name}</small>
                      </td>
                      <td className="is-numeric">{holdingDisplay(result.native.amount)}</td>
                      <td className="is-numeric">
                        {result.native.rate != null
                          ? `$${formatPrice(result.native.rate, "price")}`
                          : "unpriced"}
                      </td>
                      <td className="is-numeric">
                        {result.native.value != null
                          ? `$${formatCompact(result.native.value)}`
                          : "—"}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <p className="overview-muted">
                Token balances and transfer history need an indexer, so this chain shows the native
                balance and its live USD estimate only.
              </p>
            </>
          )}

          {result.transfers.length > 0 ? (
            <div className="market-table-wrap">
              <table className="market-table">
                <thead>
                  <tr>
                    <th>Recent transfer</th>
                    <th>Asset</th>
                    <th className="is-numeric">Amount</th>
                    <th>Direction</th>
                    <th>Counterparty</th>
                    <th>Time</th>
                  </tr>
                </thead>
                <tbody>
                  {result.transfers.map((transfer) => (
                    <tr className="market-row" key={`${transfer.hash}-${transfer.symbol}`}>
                      <td>
                        <a
                          href={`${result.explorer}/tx/${transfer.hash}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={transfer.hash}
                        >
                          {shortHash(transfer.hash)}
                        </a>{" "}
                        <small className="onchain-name">{transfer.type}</small>
                      </td>
                      <td>{transfer.symbol}</td>
                      <td className="is-numeric">{holdingDisplay(transfer.amount)}</td>
                      <td className={transfer.direction === "in" ? "value-up" : "value-down"}>
                        {transfer.direction === "in" ? "In" : "Out"}
                      </td>
                      <td className="onchain-counterparty" title={transfer.counterparty ?? undefined}>
                        {transfer.counterparty ? shortAddress(transfer.counterparty) : "—"}
                      </td>
                      <td>
                        {transfer.timestamp
                          ? formatUtc(new Date(transfer.timestamp).toISOString())
                          : "No timestamp"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}

          <p className="wallet-warning">
            Values are estimates from third-party prices and can be stale. The liquid estimate
            excludes unverified tokens with thin markets or spam-pattern names; show unverified
            rows to inspect their quoted value without adding them to the headline. Balances
            reflect the latest block at read time, not a guaranteed settlement. Token indexing and
            transfer history are limited to Ethereum in this build; on Base, Optimism and Polygon
            only the native balance and a live USD quote are shown.
          </p>
        </>
      ) : null}
    </section>
  );
}

const CHAIN_NAMES: Record<number, string> = {
  1: "Ethereum",
  10: "Optimism",
  56: "BNB Chain",
  137: "Polygon",
  324: "zkSync Era",
  8453: "Base",
  42161: "Arbitrum One",
  43114: "Avalanche",
  59144: "Linea",
  534352: "Scroll",
};

function chainLabel(id: number): string {
  return CHAIN_NAMES[id] ?? `Chain ${id}`;
}

export default function WalletView({ signedIn, onRequestSignIn }: WalletViewProps) {
  const [address, setAddress] = usePersistentState<string>("klurien.walletAddress.v1", "");
  const [input, setInput] = useState(address);
  const [network, setNetwork] = usePersistentState<InspectorNetwork>(
    "klurien.walletInspectorNetwork.v1",
    "mainnet",
  );
  const [message, setMessage] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<WalletSnapshot>({
    key: "",
    state: null,
    orders: [],
    fills: [],
    error: null,
  });

  const [wallets, setWallets] = useState<WalletLink[]>([]);
  const [walletsLoaded, setWalletsLoaded] = useState(false);
  const [walletsError, setWalletsError] = useState<string | null>(null);
  const [labelInput, setLabelInput] = useState("");
  const [linkBusy, setLinkBusy] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [linkSuccess, setLinkSuccess] = useState<string | null>(null);
  const [pendingRevoke, setPendingRevoke] = useState<string | null>(null);
  const [revokeBusyId, setRevokeBusyId] = useState<string | null>(null);

  const validAddress = ADDRESS_RE.test(address);
  const snapshotKey = `${network}:${address}`;
  const inspectorEndpoint = INFO_ENDPOINTS[network];

  const refreshWallets = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await api.wallets(false, signal);
      setWallets(response.data.wallets);
      setWalletsError(null);
    } catch (error) {
      if (signal?.aborted) return;
      setWalletsError(errorMessage(error));
    } finally {
      if (!signal?.aborted) setWalletsLoaded(true);
    }
  }, []);

  useEffect(() => {
    if (!signedIn) return;
    const controller = new AbortController();
    api
      .wallets(false, controller.signal)
      .then((response) => {
        setWallets(response.data.wallets);
        setWalletsError(null);
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setWalletsError(errorMessage(error));
      })
      .finally(() => {
        if (!controller.signal.aborted) setWalletsLoaded(true);
      });
    return () => controller.abort();
  }, [signedIn]);

  useEffect(() => {
    if (!validAddress) return;
    let active = true;
    let inFlight = false;
    let controller = new AbortController();
    const endpoint = INFO_ENDPOINTS[network];
    const key = `${network}:${address}`;

    const load = async () => {
      if (inFlight || document.visibilityState !== "visible") return;
      inFlight = true;
      controller = new AbortController();
      try {
        const [state, orders, fills] = await Promise.all([
          postInfo<ClearinghouseState>(
            endpoint,
            { type: "clearinghouseState", user: address },
            controller.signal,
          ),
          postInfo<OpenOrder[]>(endpoint, { type: "openOrders", user: address }, controller.signal),
          postInfo<UserFill[]>(
            endpoint,
            { type: "userFills", user: address },
            controller.signal,
          ),
        ]);
        if (active) {
          setSnapshot({ key, state, orders, fills: fills.slice(0, 25), error: null });
        }
      } catch (error) {
        if (!active) return;
        if (error instanceof DOMException && error.name === "AbortError") return;
        setSnapshot({
          key,
          state: null,
          orders: [],
          fills: [],
          error: error instanceof Error ? error.message : "Wallet data unavailable.",
        });
      } finally {
        inFlight = false;
      }
    };

    void load();
    const timer = window.setInterval(() => void load(), 30_000);
    return () => {
      active = false;
      window.clearInterval(timer);
      controller.abort();
    };
  }, [address, network, validAddress]);

  const connectAddress = async () => {
    try {
      const provider = getBrowserWallet();
      const { address: account } = await getConnectedWallet(provider, true);
      setInput(account);
      setAddress(account);
      setMessage(null);
    } catch (error) {
      setMessage(errorMessage(error));
    }
  };

  const loadAddress = () => {
    const next = input.trim();
    if (!ADDRESS_RE.test(next)) {
      setMessage("Enter a valid 0x… public address.");
      return;
    }
    setAddress(next);
    setMessage(null);
  };

  const linkBrowserWallet = async () => {
    if (!signedIn || linkBusy) return;
    setLinkBusy(true);
    setLinkError(null);
    setLinkSuccess(null);
    try {
      const provider = getBrowserWallet();
      const { address: account, chainId } = await getConnectedWallet(provider, true);
      const challengeResponse = await api.createWalletChallenge(account, chainId);
      const challenge = challengeResponse.data.challenge;
      const signature = await personalSign(provider, account, challenge.message);
      const linkResponse = await api.linkWallet(
        challenge.challenge_id,
        account,
        signature,
        labelInput.trim() || null,
      );
      const wallet = linkResponse.data.wallet;
      setWallets((previous) => [
        wallet,
        ...previous.filter((item) => item.id !== wallet.id && item.address !== wallet.address),
      ]);
      setLinkSuccess(
        `Verified ownership of ${shortAddress(wallet.address)} and linked the public address.`,
      );
      setLabelInput("");
      setPendingRevoke(null);
      setInput(wallet.address);
      setAddress(wallet.address);
      setWalletSourcePreference("browser");
    } catch (error) {
      setLinkError(errorMessage(error));
    } finally {
      setLinkBusy(false);
    }
  };

  const linkEmbeddedWallet = async (label: string | null): Promise<string> => {
    if (!signedIn) throw new Error("Sign in to link and verify a wallet.");
    if (linkBusy) throw new Error("A wallet verification is already in progress.");
    setLinkBusy(true);
    setLinkError(null);
    setLinkSuccess(null);
    try {
      const provider = getEmbeddedWalletProvider();
      const { address: account, chainId } = await getConnectedWallet(provider, true);
      const challengeResponse = await api.createWalletChallenge(account, chainId);
      const challenge = challengeResponse.data.challenge;
      const signature = await personalSign(provider, account, challenge.message);
      const linkResponse = await api.linkWallet(
        challenge.challenge_id,
        account,
        signature,
        label?.trim() || null,
      );
      const wallet = linkResponse.data.wallet;
      setWallets((previous) => [
        wallet,
        ...previous.filter((item) => item.id !== wallet.id && item.address !== wallet.address),
      ]);
      setWalletsLoaded(true);
      setLinkSuccess(
        `Verified ownership of ${shortAddress(wallet.address)} and linked the public address.`,
      );
      setPendingRevoke(null);
      setInput(wallet.address);
      setAddress(wallet.address);
      setWalletSourcePreference("embedded");
      return `Verified ${shortAddress(wallet.address)} locally. This wallet is now selected for signing trade intents.`;
    } finally {
      setLinkBusy(false);
    }
  };

  const adoptEmbeddedAddress = useCallback(
    (next: string) => {
      if (!ADDRESS_RE.test(next)) return;
      setInput(next);
      setAddress(next);
    },
    [setAddress],
  );

  const revokeWallet = async (id: string) => {
    if (revokeBusyId) return;
    setRevokeBusyId(id);
    setLinkError(null);
    setLinkSuccess(null);
    try {
      await api.revokeWallet(id);
      setWallets((previous) => previous.filter((item) => item.id !== id));
      setLinkSuccess(
        "Wallet link revoked. Future order intents cannot use it; existing venue orders are unaffected.",
      );
      setPendingRevoke(null);
    } catch (error) {
      setLinkError(errorMessage(error));
    } finally {
      setRevokeBusyId(null);
    }
  };

  const current = snapshot.key === snapshotKey ? snapshot : null;
  const loading = validAddress && !current;
  const [walletTab, setWalletTab] = useState<
    "wallet" | "overview" | "onchain" | "receive" | "send" | "learn"
  >("wallet");
  const [addressCopied, setAddressCopied] = useState(false);
  const copyAddress = async () => {
    if (!validAddress) return;
    try {
      await navigator.clipboard.writeText(address);
      setAddressCopied(true);
      window.setTimeout(() => setAddressCopied(false), 2000);
    } catch {
      setAddressCopied(false);
    }
  };
  const positions = current?.state?.assetPositions ?? [];
  const unrealized = positions.reduce(
    (sum, item) => sum + (number(item.position.unrealizedPnl) ?? 0),
    0,
  );
  const networkLabel = network === "testnet" ? "testnet · mock funds" : "mainnet · read-only";

  return (
    <section className="wallet-view" aria-label="Wallet and account">
      <header className="view-head">
        <div>
          <h2>Wallet</h2>
          <p>
            Create a self-custody wallet in this browser, verify wallet ownership, inspect public
            Hyperliquid accounts and review positions. Klurien servers never hold funds or keys.
          </p>
        </div>
        <div className="view-provenance">
          <div className="provenance-line">
            <span className="source-pill">Hyperliquid</span>
            <span>Public info · read-only</span>
          </div>
          <span className="provenance-time">
            {validAddress ? `${networkLabel} · ${address.slice(0, 6)}…${address.slice(-4)}` : "No address loaded"}
          </span>
        </div>
      </header>

      <nav className="wallet-tabs" role="tablist" aria-label="Wallet sections">
        {(
          [
            ["wallet", "Klurien Wallet", "Create, import, back up and use a wallet in this browser"],
            ["overview", "My wallet", "Balances, positions, orders and fills"],
            ["onchain", "On-chain", "Live EVM balances and transfers"],
            ["receive", "Receive", "How to safely receive crypto"],
            ["send", "Send", "What to check before a transfer"],
            ["learn", "Learn", "Plain-language wallet glossary"],
          ] as const
        ).map(([id, label, note]) => (
          <button
            key={id}
            role="tab"
            aria-selected={walletTab === id}
            className={walletTab === id ? "is-active" : ""}
            onClick={() => setWalletTab(id)}
            title={note}
          >
            {label}
          </button>
        ))}
      </nav>

      <div className="wallet-panel" hidden={walletTab !== "wallet"}>
        <EmbeddedWalletPanel
          signedIn={signedIn}
          onRequestSignIn={onRequestSignIn}
          linkedWallets={wallets}
          onLinkWallet={linkEmbeddedWallet}
          onAddressChange={adoptEmbeddedAddress}
          onOpenOnchain={() => setWalletTab("onchain")}
          onOpenReceive={() => setWalletTab("receive")}
          onOpenMyWallet={() => setWalletTab("overview")}
        />
      </div>

      <div className="wallet-panel" hidden={walletTab !== "overview"}>
        <ol className="wallet-onboarding" aria-label="Getting started with the wallet">
          <li>
            <b>1 · Create, connect or inspect</b>
            <span>
              Create a Klurien Wallet in this browser, link an external wallet, or paste any public
              0x address below.
            </span>
          </li>
          <li>
            <b>2 · Read your account</b>
            <span>Balances, positions, open orders and recent fills, as the venue reports them.</span>
          </li>
          <li>
            <b>3 · Learn the terms</b>
            <span>Open Learn for plain-language explanations of networks, gas and addresses.</span>
          </li>
        </ol>

      <section className="wallet-section wallet-links-section" aria-label="Verified wallet links">
        <div className="wallet-section-head">
          <h3>Verified wallet links</h3>
          <span className="wallet-chip">Non-custodial</span>
        </div>
        <details className="section-disclosure">
          <summary>How wallet linking works</summary>
          <p>
            Linking proves you control a public address by signing a single-use message. It is not
            login, not custody and not permission to move funds. Klurien stores only the public
            address, label, verification metadata and audit events.
          </p>
        </details>

        {!signedIn ? (
          <div className="wallet-signin">
            <b className="inline-kicker">Sign in required</b>
            <p>
              Sign in to link a wallet for testnet execution and saved account workflows. The
              read-only address inspector below works without signing in.
            </p>
            <button className="state-action" onClick={onRequestSignIn}>
              Sign in
            </button>
          </div>
        ) : (
          <>
            {linkError ? (
              <div className="overview-error" role="alert">
                <b>Wallet link error</b>
                <span>{linkError}</span>
              </div>
            ) : null}
            {linkSuccess ? (
              <div className="wallet-success" role="status">
                <b>Wallet link updated</b>
                <span>{linkSuccess}</span>
              </div>
            ) : null}

            <div className="wallet-link-form">
              <label>
                <span>Optional label</span>
                <input
                  value={labelInput}
                  onChange={(event) => setLabelInput(event.target.value)}
                  placeholder="Trading wallet"
                  maxLength={60}
                  spellCheck={false}
                />
              </label>
              <button
                className="workspace-action wallet-link-button"
                onClick={linkBrowserWallet}
                disabled={linkBusy}
              >
                {linkBusy ? "Waiting for wallet signature…" : "Connect & verify wallet"}
              </button>
            </div>
            <p className="wallet-disclosure">
              Ownership proof: EIP-191 <code>personal_sign</code> recovered as an EOA signature.
              Smart-contract wallets (EIP-1271) are not yet verified. No seed phrase or private key
              is sent to Klurien servers, the ownership signature is used once and not stored, and
              no gas is spent. For the built-in browser wallet, link it from the Klurien Wallet
              tab.
            </p>

            {walletsError && !walletsLoaded ? (
              <div className="overview-error" role="alert">
                <b>Wallet links unavailable</b>
                <span>{walletsError}</span>
                <button
                  className="workspace-action"
                  onClick={() => {
                    setWalletsLoaded(false);
                    void refreshWallets();
                  }}
                >
                  Retry
                </button>
              </div>
            ) : !walletsLoaded ? (
              <p className="overview-muted wallet-links-state">Reading verified wallet links…</p>
            ) : wallets.length === 0 ? (
              <p className="overview-muted wallet-links-state">
                No wallets linked yet. Connect an EVM browser wallet above to prove ownership of its
                public address.
              </p>
            ) : (
              <div className="wallet-link-list">
                {wallets.map((wallet) => (
                  <article className="wallet-link-row" key={wallet.id}>
                    <div className="wallet-link-main">
                      <b>{wallet.label || "Linked wallet"}</b>
                      <code>{wallet.address}</code>
                      <small>
                        {chainLabel(wallet.chain_id)} · verified {formatUtc(wallet.verified_at)} ·{" "}
                        {wallet.verification.method}
                      </small>
                      <small>
                        Private key stored: {wallet.verification.private_key_stored ? "yes" : "no"} ·
                        signature stored: {wallet.verification.signature_stored ? "yes" : "no"}
                      </small>
                    </div>
                    <div className="wallet-link-actions">
                      {pendingRevoke === wallet.id ? (
                        <>
                          <button
                            className="workspace-action is-danger"
                            onClick={() => void revokeWallet(wallet.id)}
                            disabled={revokeBusyId === wallet.id}
                          >
                            {revokeBusyId === wallet.id ? "Revoking…" : "Confirm revoke"}
                          </button>
                          <button
                            className="workspace-action"
                            onClick={() => setPendingRevoke(null)}
                            disabled={revokeBusyId === wallet.id}
                          >
                            Keep
                          </button>
                        </>
                      ) : (
                        <button
                          className="workspace-action is-danger"
                          onClick={() => setPendingRevoke(wallet.id)}
                        >
                          Revoke
                        </button>
                      )}
                    </div>
                    {pendingRevoke === wallet.id ? (
                      <p className="wallet-revoke-note">
                        Revoking stops future Klurien order intents from using this link. Orders already
                        signed and sent to Hyperliquid remain on your wallet and must be managed at the
                        venue; revocation cannot cancel them.
                      </p>
                    ) : null}
                  </article>
                ))}
              </div>
            )}
          </>
        )}
      </section>

      <section className="wallet-section wallet-inspector-section" aria-label="Read-only account inspector">
        <div className="wallet-section-head">
          <h3>Read-only account inspector</h3>
          <div className="wallet-network-toggle" role="group" aria-label="Account read network">
            <button
              className={network === "mainnet" ? "is-active" : ""}
              onClick={() => setNetwork("mainnet")}
              aria-pressed={network === "mainnet"}
            >
              Mainnet
            </button>
            <button
              className={network === "testnet" ? "is-active" : ""}
              onClick={() => setNetwork("testnet")}
              aria-pressed={network === "testnet"}
            >
              Testnet
            </button>
          </div>
        </div>
        <p className="overview-muted">
          Reads public account state from Hyperliquid&apos;s {network} public info endpoint using an
          address only. No signature is requested and nothing is submitted.
          {network === "testnet"
            ? " Testnet balances are mock funds; Hyperliquid's faucet requires a mainnet deposit from the same address."
            : " Mainnet reads reflect real account state; mainnet order execution is locked in this terminal."}
        </p>

        <div className="wallet-connect">
          <label>
            <span>Public address · {network === "mainnet" ? "Mainnet" : "Testnet"}</span>
            <input
              value={input}
              onChange={(event) => setInput(event.target.value.trim())}
              placeholder="0x…"
              spellCheck={false}
              maxLength={42}
            />
          </label>
          <button className="workspace-action" onClick={loadAddress}>
            Load address
          </button>
          <button className="workspace-action" onClick={() => void connectAddress()}>
            Use browser address
          </button>
          <span className="wallet-connect-note">Address only · no signature request</span>
        </div>

        {network === "testnet" ? (
          <p className="wallet-inspector-note">
            Need testnet funds?{" "}
            <a
              href="https://app.hyperliquid-testnet.xyz/drip"
              target="_blank"
              rel="noreferrer noopener"
            >
              Official Hyperliquid testnet faucet
            </a>{" "}
            (requires a mainnet deposit with the same address).
          </p>
        ) : null}

        {message ? (
          <div className="overview-error" role="alert">
            <b>Wallet message</b>
            <span>{message}</span>
          </div>
        ) : null}

        <div className="wallet-lock">
          <b>Mainnet execution gated · owner authorization required</b>
          <span>
            This view only reads public accounts and verifies ownership. Testnet limit and market
            orders are previewed and signed in the Trade workspace with your browser wallet.
            Real-money mainnet execution requires an explicit owner authorization recorded in the
            Admin Center; no deployment setting can grant it.
          </span>
        </div>

        {!validAddress ? (
          <div className="wallet-empty">
            <b className="inline-kicker">No wallet loaded</b>
            <p>
              Link a browser wallet above for verified testnet access, or paste any 0x address to
              inspect public positions. Klurien servers never ask for or receive your seed phrase or
              private key.
            </p>
          </div>
        ) : loading ? (
          <div className="wallet-empty">
            <b className="inline-kicker">Reading public account</b>
            <p>
              Fetching Hyperliquid {network} account state, open orders and recent fills from the
              public info endpoint.
            </p>
          </div>
        ) : current?.error ? (
          <div className="overview-error" role="alert">
            <b>Account unavailable</b>
            <span>{current.error}</span>
            <small>Endpoint: {inspectorEndpoint}</small>
          </div>
        ) : (
          <>
            <div className="wallet-address-line">
              <span>{address}</span>
              <span>
                {network.toUpperCase()} · updated{" "}
                {current?.state?.time ? formatUtc(new Date(current.state.time).toISOString()) : "—"}
              </span>
            </div>

            <div className="wallet-summary">
              <div className="wallet-summary-primary">
                <span className="wallet-summary-label">
                  Portfolio value · Hyperliquid {network}
                </span>
                <b>{money(current?.state?.marginSummary.accountValue)}</b>
                <span
                  className={`wallet-summary-change ${
                    unrealized >= 0 ? "value-up" : "value-down"
                  }`}
                >
                  {unrealized >= 0 ? "+" : ""}
                  {money(unrealized)} unrealized PnL
                </span>
                <small>Reported by the venue&apos;s public info endpoint, not a Klurien valuation.</small>
              </div>
              <div className="wallet-summary-grid">
                {[
                  ["Withdrawable", money(current?.state?.withdrawable)],
                  ["Margin used", money(current?.state?.crossMarginSummary.totalMarginUsed)],
                  ["Maintenance", money(current?.state?.crossMaintenanceMarginUsed)],
                  ["Positions", String(positions.length)],
                  ["Open orders", String(current?.orders.length ?? 0)],
                ].map(([label, value]) => (
                  <div className="wallet-summary-cell" key={label}>
                    <span>{label}</span>
                    <b>{value}</b>
                  </div>
                ))}
              </div>
            </div>

            <section className="wallet-section">
              <h3>Positions</h3>
              {positions.length === 0 ? (
                <p className="overview-muted">
                  No Hyperliquid {network} perpetual positions for this address.
                </p>
              ) : (
                <div className="market-table-wrap">
                  <table className="market-table">
                    <thead>
                      <tr>
                        <th>Coin</th>
                        <th>Side</th>
                        <th className="is-numeric">Size</th>
                        <th className="is-numeric">Entry</th>
                        <th className="is-numeric">Value</th>
                        <th className="is-numeric">uPnL</th>
                        <th className="is-numeric">ROE</th>
                        <th className="is-numeric">Leverage</th>
                        <th className="is-numeric">Liq.</th>
                      </tr>
                    </thead>
                    <tbody>
                      {positions.map(({ position }) => {
                        const size = number(position.szi) ?? 0;
                        return (
                          <tr className="market-row" key={position.coin}>
                            <td>{position.coin}</td>
                            <td className={size >= 0 ? "value-up" : "value-down"}>
                              {size >= 0 ? "Long" : "Short"}
                            </td>
                            <td className="is-numeric">{Math.abs(size)}</td>
                            <td className="is-numeric">
                              {formatPrice(number(position.entryPx), "price")}
                            </td>
                            <td className="is-numeric">{money(position.positionValue)}</td>
                            <td
                              className={`is-numeric ${
                                (number(position.unrealizedPnl) ?? 0) >= 0
                                  ? "value-up"
                                  : "value-down"
                              }`}
                            >
                              {money(position.unrealizedPnl)}
                            </td>
                            <td className="is-numeric">
                              {number(position.returnOnEquity) != null
                                ? `${((number(position.returnOnEquity) ?? 0) * 100).toFixed(2)}%`
                                : "—"}
                            </td>
                            <td className="is-numeric">
                              {position.leverage?.value ?? "—"}× {position.leverage?.type ?? ""}
                            </td>
                            <td className="is-numeric">
                              {formatPrice(number(position.liquidationPx), "price")}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            <div className="wallet-activity-head">
              <h3>Activity</h3>
              <span>Open orders and the 25 most recent fills, as reported by Hyperliquid.</span>
            </div>

            <div className="wallet-two">
              <section className="wallet-section">
                <h3>Open orders</h3>
                {current?.orders.length ? (
                  <div className="market-table-wrap">
                    <table className="market-table">
                      <thead>
                        <tr>
                          <th>Coin</th>
                          <th>Side</th>
                          <th className="is-numeric">Size</th>
                          <th className="is-numeric">Limit</th>
                          <th>Placed</th>
                        </tr>
                      </thead>
                      <tbody>
                        {current.orders.map((order) => (
                          <tr className="market-row" key={order.oid}>
                            <td>{order.coin}</td>
                            <td className={order.side === "B" ? "value-up" : "value-down"}>
                              {sideLabel(order.side)}
                            </td>
                            <td className="is-numeric">{order.sz}</td>
                            <td className="is-numeric">
                              {formatPrice(number(order.limitPx), "price")}
                            </td>
                            <td>{formatUtc(new Date(order.timestamp).toISOString())}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="overview-muted">No open orders.</p>
                )}
              </section>

              <section className="wallet-section">
                <h3>Recent fills</h3>
                {current?.fills.length ? (
                  <div className="market-table-wrap">
                    <table className="market-table">
                      <thead>
                        <tr>
                          <th>Coin</th>
                          <th>Direction</th>
                          <th className="is-numeric">Size</th>
                          <th className="is-numeric">Price</th>
                          <th className="is-numeric">Closed PnL</th>
                          <th>Fee</th>
                        </tr>
                      </thead>
                      <tbody>
                        {current.fills.map((fill, index) => (
                          <tr className="market-row" key={`${fill.time}-${index}`}>
                            <td>{fill.coin}</td>
                            <td>{fill.dir}</td>
                            <td className="is-numeric">{fill.sz}</td>
                            <td className="is-numeric">
                              {formatPrice(number(fill.px), "price")}
                            </td>
                            <td
                              className={`is-numeric ${
                                (number(fill.closedPnl) ?? 0) >= 0 ? "value-up" : "value-down"
                              }`}
                            >
                              {money(fill.closedPnl)}
                            </td>
                            <td>{money(fill.fee)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="overview-muted">No recent fills.</p>
                )}
              </section>
            </div>
          </>
        )}
      </section>
      </div>

      <div className="wallet-panel" hidden={walletTab !== "onchain"}>
        <OnchainPortfolio defaultAddress={validAddress ? address : ""} />
      </div>

      <div className="wallet-panel" hidden={walletTab !== "receive"}>
        <section className="wallet-section">
          <h3>Receive crypto</h3>
          <p className="wallet-lead">
            Receiving means giving someone your public address. You never share a seed phrase or
            private key to receive funds.
          </p>

          <div className="wallet-receive-grid">
            <div className="wallet-address-card">
              <span className="wallet-address-label">
                Public address · Hyperliquid {network}
              </span>
              <code>{validAddress ? address : "No address loaded"}</code>
              {validAddress ? (
                <button className="workspace-action" onClick={() => void copyAddress()}>
                  {addressCopied ? "Copied" : "Copy address"}
                </button>
              ) : (
                <button className="workspace-action" onClick={() => setWalletTab("overview")}>
                  Load an address first
                </button>
              )}
            </div>
            {validAddress ? (
              <AddressQr
                value={address}
                caption={`Public address QR · scan with a wallet app`}
              />
            ) : null}
          </div>

          <dl className="wallet-terms">
            <div>
              <dt>Wallet address</dt>
              <dd>Where someone can send your crypto. It is public and safe to share.</dd>
            </div>
            <div>
              <dt>Network</dt>
              <dd>
                The blockchain used to transfer an asset. The sender must use a network the
                receiving account supports.
              </dd>
            </div>
            <div>
              <dt>Memo / tag</dt>
              <dd>
                Some venues require an extra identifier. A deposit missing a required memo can be
                lost.
              </dd>
            </div>
            <div>
              <dt>Wrong network</dt>
              <dd>
                Transfers on the wrong network can be unrecoverable. Check the venue&apos;s official
                deposit page before sending.
              </dd>
            </div>
          </dl>

          <p className="wallet-warning">
            This build never signs transfers. Always confirm the address and network in the venue
            or wallet that sends the funds.
          </p>
        </section>
      </div>

      <div className="wallet-panel" hidden={walletTab !== "send"}>
        <section className="wallet-section">
          <h3>Send crypto</h3>
          <p className="wallet-lead">
            Sending moves assets out of a wallet. Klurien does not hold funds and does not sign
            transfers in this build — including Klurien Wallet, which only signs messages and
            Hyperliquid testnet order intents.
          </p>
          <ol className="wallet-checklist">
            <li>
              <b>Check the destination address</b>
              <span>Compare the first and last four characters with the source you trust.</span>
            </li>
            <li>
              <b>Choose the right network</b>
              <span>The destination must support the network you send on.</span>
            </li>
            <li>
              <b>Leave room for the fee</b>
              <span>Gas is paid to the network, not to Klurien.</span>
            </li>
            <li>
              <b>Assume it is irreversible</b>
              <span>A confirmed transfer cannot be undone by Klurien.</span>
            </li>
          </ol>
          <div className="wallet-lock">
            <b>Sending disabled in this build</b>
            <span>
              No transfer signing is implemented. To move funds today, use the venue or your own
              wallet, where you control the keys.
            </span>
          </div>
          <button
            className="workspace-action"
            disabled
            title="Transfer signing is not implemented; this is a read-only wallet workspace."
          >
            Send (not available)
          </button>
        </section>
      </div>

      <div className="wallet-panel" hidden={walletTab !== "learn"}>
        <section className="wallet-section">
          <h3>Wallet terms, in plain language</h3>
          <p className="wallet-lead">
            Short definitions for the words that show up on this page and in the trading
            workspace.
          </p>
          <dl className="wallet-glossary">
            {[
              ["Wallet address", "A public identifier for an account, usually starting with 0x. Safe to share when receiving."],
              ["Recovery phrase / private key", "The secret that controls a wallet. Never share it. Klurien servers never receive it; a Klurien Wallet is encrypted only in your browser."],
              ["Network (chain)", "The blockchain an asset moves on. The same ticker can exist on several networks."],
              ["Gas fee", "A small payment to the network that processes a transaction."],
              ["Stablecoin", "A token designed to track a fiat currency, such as USDT or USDC tracking the US dollar."],
              ["USDT / USDC", "Two widely used dollar-tracking stablecoins, issued by different companies."],
              ["Perpetual (perp)", "A futures contract without expiry, funded periodically between longs and shorts."],
              ["Funding rate", "The periodic payment between long and short perp positions, reported by the venue."],
              ["Margin", "Collateral committed to keep a leveraged position open."],
              ["Liquidation price", "The price at which a leveraged position can be closed by the venue."],
            ].map(([term, explanation]) => (
              <div key={term}>
                <dt>{term}</dt>
                <dd>{explanation}</dd>
              </div>
            ))}
          </dl>
          <div className="wallet-two">
            <div className="wallet-boundary">
              <span className="provider-section-label">Klurien can</span>
              <span>Create an optional wallet encrypted in this browser.</span>
              <span>Read public account state and verify ownership with a signed message.</span>
              <span>Sign Hyperliquid testnet order intents locally with your selected wallet.</span>
            </div>
            <div className="wallet-boundary">
              <span className="provider-section-label">Klurien cannot</span>
              <span>See your wallet password, recovery phrase or private key on our servers.</span>
              <span>Hold funds, sign or send token transfers, or lend you keys.</span>
              <span>Recover a lost backup or reverse a transaction.</span>
            </div>
          </div>
        </section>
      </div>
    </section>
  );
}
