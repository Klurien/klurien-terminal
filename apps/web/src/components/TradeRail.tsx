"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent,
} from "react";

import { ApiError, api } from "@/lib/api";
import { formatCompact, formatPct, formatPrice, formatUtc } from "@/lib/format";
import { useNow } from "@/lib/hooks";
import type {
  CreateOrderIntentRequest,
  ExecutionCapabilities,
  MainnetAuthorizationStatus,
  OrderIntent,
  OrderIntentStatus,
  TimeInForce,
  VenueAccountEnvelope,
  WalletLink,
} from "@/lib/types";
import {
  cancelHyperliquidOrders,
  fetchHyperliquidBook,
  getConnectedWallet,
  getSigningWallet,
  sameAddress,
  setHyperliquidLeverage,
  shortAddress,
  submitHyperliquidOrder,
  type HyperliquidBook,
  type HyperliquidOrderParams,
} from "@/lib/wallet";

interface TradeRailProps {
  symbol: string;
  price: number | null;
  priceSource: string | null;
  at: number | null;
  signedIn: boolean;
  onRequestSignIn: () => void;
  onOpenWallet: () => void;
  onResizeStart?: (event: PointerEvent<HTMLDivElement>) => void;
  onResizeKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
  onAccountSnapshot?: (snapshot: VenueAccountEnvelope["data"] | null) => void;
  onSelectSymbol?: (symbol: string) => void;
}

type SizeMode = "notional" | "size";
type Side = "buy" | "sell";
type RailTab = "ticket" | "account" | "orders" | "safety";
type TradingNetwork = "testnet" | "mainnet";
type OrderType = "limit" | "market" | "trigger";
type TriggerKind = "tp" | "sl";
type SigningStage = "preflight" | "signing" | "recording" | null;
type IntentActionKind = "cancel" | "reconcile" | "refresh" | "venue-cancel" | "leverage";

interface IntentActionState {
  id: string;
  action: IntentActionKind;
}

interface MidState {
  key: string;
  asset: string | null;
  mid: number | null;
  at: number | null;
  source: string | null;
  error: string | null;
}

const RAIL_TABS: Array<{ id: RailTab; label: string; hint: string }> = [
  { id: "ticket", label: "Ticket", hint: "Order entry, preview and venue reference" },
  { id: "account", label: "Account", hint: "Balances, positions, open orders and fills" },
  { id: "orders", label: "Orders", hint: "Recent order intents and their status" },
  { id: "safety", label: "Safety", hint: "Mainnet authorization and custody model" },
];

const DEFAULT_FAUCET_URL = "https://app.hyperliquid-testnet.xyz/drip";
const DECIMAL_RE = /^(?:\d+(?:\.\d+)?|\.\d+)$/;

const STATUS_LABEL: Record<OrderIntentStatus, string> = {
  awaiting_signature: "Awaiting signature",
  rejected: "Risk rejected",
  cancelled: "Cancelled",
  expired: "Expired",
  submitted: "Submitted · reported",
  submission_unknown: "Submission unknown",
  confirmed_open: "Confirmed open",
  confirmed_filled: "Confirmed filled",
  confirmed_closed: "Confirmed closed",
  venue_rejected: "Venue rejected",
  submit_failed: "Submit failed",
};

const RECONCILABLE: ReadonlySet<OrderIntentStatus> = new Set<OrderIntentStatus>([
  "submitted",
  "submission_unknown",
  "confirmed_open",
  "confirmed_filled",
  "confirmed_closed",
  "venue_rejected",
]);


interface OpenVenuePosition {
  coin: string;
  szi: string;
  entryPx?: string | null;
  unrealizedPnl: string;
  long: boolean;
  absSize: string;
}

function findOpenPosition(
  snapshot: VenueAccountEnvelope["data"],
  coinHints: string[],
): OpenVenuePosition | null {
  const candidates = snapshot.perps.state.assetPositions ?? [];
  const hints = new Set(coinHints.map((hint) => hint.trim().toUpperCase()).filter(Boolean));
  for (const item of candidates) {
    const position = item?.position;
    if (!position) continue;
    const coin = String(position.coin ?? "").toUpperCase();
    if (!hints.has(coin)) continue;
    const szi = Number(position.szi);
    if (!Number.isFinite(szi) || szi === 0) continue;
    return {
      coin: String(position.coin),
      szi: position.szi,
      entryPx: position.entryPx,
      unrealizedPnl: position.unrealizedPnl,
      long: szi > 0,
      absSize: String(position.szi).replace(/^[+-]/, ""),
    };
  }
  return null;
}

function signedUsd(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const sign = value > 0 ? "+" : value < 0 ? "−" : "";
  const size = Math.abs(value);
  const body = size >= 1000 ? formatCompact(size) : size.toFixed(2).replace(/\.00$/, "");
  return `${sign}$${body}`;
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "Unknown error";
}

function apiErrorCode(error: unknown): string | null {
  return error instanceof ApiError ? error.code : null;
}

function formatInputDecimal(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "";
  // Hyperliquid limit prices allow at most 5 significant figures for
  // non-integer prices. Round the tracked mid to that precision so the
  // prefilled limit is venue-valid instead of failing the risk check.
  const rounded = Number(value.toPrecision(5));
  const exponent = Math.floor(Math.log10(rounded));
  const decimals = Math.min(18, Math.max(0, 4 - exponent));
  return rounded
    .toFixed(decimals)
    .replace(/(\.\d*?)0+$/, "$1")
    .replace(/\.$/, "");
}

function positiveDecimal(raw: string): string | null {
  const trimmed = raw.trim();
  if (!DECIMAL_RE.test(trimmed)) return null;
  const numeric = Number(trimmed);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return trimmed;
}

function statusTone(status: OrderIntentStatus): string {
  if (status === "confirmed_open" || status === "confirmed_filled" || status === "confirmed_closed") {
    return "is-ok";
  }
  if (status === "submitted") return "is-reported";
  if (status === "awaiting_signature") return "is-pending";
  if (status === "submission_unknown") return "is-warn";
  return "is-rejected";
}

function statusHeadline(intent: OrderIntent): string {
  switch (intent.status) {
    case "submitted":
      return "Browser-reported acceptance · not server-verified";
    case "submission_unknown":
      return "Submission outcome unknown";
    case "confirmed_open":
      return "Venue-confirmed open order";
    case "confirmed_filled":
      return "Venue-confirmed filled order";
    case "confirmed_closed":
      return "Venue-confirmed closed order";
    case "venue_rejected":
      return "Venue rejected order";
    case "submit_failed":
      return "Submission failed";
    case "expired":
      return "Intent expired unsigned";
    case "cancelled":
      return "Intent cancelled unsigned";
    default:
      return STATUS_LABEL[intent.status];
  }
}

function statusDescription(intent: OrderIntent): string {
  switch (intent.status) {
    case "submitted":
      return (
        "The browser wallet path reported that Hyperliquid accepted the signed request. " +
        "This is not server-verified acceptance; reconciliation checks the venue's public " +
        "orderStatus for this cloid."
      );
    case "submission_unknown":
      return (
        "The signed action left the browser but no venue response was observed. The order may or " +
        `may not exist at Hyperliquid ${intent.network}. Reconcile by cloid before retrying.`
      );
    case "confirmed_open":
      return "Reconciled against Hyperliquid public orderStatus: the order is open at the venue.";
    case "confirmed_filled":
      return "Reconciled against Hyperliquid public orderStatus: the order is filled at the venue.";
    case "confirmed_closed":
      return "Reconciled against Hyperliquid public orderStatus: the order is closed or cancelled at the venue.";
    case "venue_rejected":
      return "Reconciled against Hyperliquid public orderStatus: the venue reports this order rejected.";
    case "submit_failed":
      return "The submission was rejected and no accepted order was recorded.";
    case "expired":
      return "The unsigned intent expired. No wallet signature was requested and nothing was submitted.";
    case "cancelled":
      return "The unsigned intent was cancelled. No wallet signature was requested and nothing was submitted.";
    default:
      return "";
  }
}

function reconciliationLine(intent: OrderIntent): string | null {
  const reconciliation = intent.reconciliation;
  if (!reconciliation) return null;
  const parts = [`reconciliation: ${reconciliation.status}`];
  if (reconciliation.venue_status) parts.push(`venue status: ${reconciliation.venue_status}`);
  if (reconciliation.oid != null) parts.push(`oid: ${reconciliation.oid}`);
  if (reconciliation.filled_size != null) {
    parts.push(`filled: ${reconciliation.filled_size}/${reconciliation.original_size ?? "?"}`);
  }
  if (reconciliation.cloid_matches === false) parts.push("cloid mismatch");
  if (reconciliation.error_code) parts.push(`error: ${reconciliation.error_code}`);
  if (reconciliation.checked_at) parts.push(`checked ${formatUtc(reconciliation.checked_at)}`);
  return parts.join(" · ");
}

export default function TradeRail({
  symbol,
  price,
  priceSource,
  at,
  signedIn,
  onRequestSignIn,
  onOpenWallet,
  onResizeStart,
  onResizeKeyDown,
  onAccountSnapshot,
  onSelectSymbol,
}: TradeRailProps) {
  const now = useNow(1000);
  const [railTab, setRailTab] = useState<RailTab>("ticket");
  const [side, setSide] = useState<Side>("buy");
  const [network, setNetwork] = useState<TradingNetwork>("testnet");
  const [orderType, setOrderType] = useState<OrderType>("limit");
  const [sizeMode, setSizeMode] = useState<SizeMode>("notional");
  const [notionalInput, setNotionalInput] = useState("1000");
  const [sizeInput, setSizeInput] = useState("0.1");
  const [tif, setTif] = useState<TimeInForce>("Gtc");
  const [leverageInput, setLeverageInput] = useState("2");
  const [reduceOnly, setReduceOnly] = useState(false);
  const [limitDraft, setLimitDraft] = useState<string | null>(null);
  const [triggerKind, setTriggerKind] = useState<TriggerKind>("sl");
  const [triggerPriceInput, setTriggerPriceInput] = useState("");
  const [triggerSizeDraft, setTriggerSizeDraft] = useState<{
    key: string;
    value: string;
  } | null>(null);

  const [midState, setMidState] = useState<MidState>({
    key: "",
    asset: null,
    mid: null,
    at: null,
    source: null,
    error: null,
  });

  const [wallets, setWallets] = useState<WalletLink[]>([]);
  const [walletsLoaded, setWalletsLoaded] = useState(false);
  const [walletsError, setWalletsError] = useState<string | null>(null);
  const [selectedWalletId, setSelectedWalletId] = useState("");

  const [capabilities, setCapabilities] = useState<ExecutionCapabilities | null>(null);
  const [capabilitiesError, setCapabilitiesError] = useState<string | null>(null);
  const [capabilitiesRetry, setCapabilitiesRetry] = useState(0);

  const [mainnetAuth, setMainnetAuth] = useState<MainnetAuthorizationStatus | null>(null);
  const [mainnetAuthError, setMainnetAuthError] = useState<string | null>(null);
  const [mainnetAuthRetry, setMainnetAuthRetry] = useState(0);
  const [accountSnapshot, setAccountSnapshot] = useState<VenueAccountEnvelope["data"] | null>(null);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [accountRetry, setAccountRetry] = useState(0);
  const [openOrderCancel, setOpenOrderCancel] = useState<string | null>(null);
  const [bookState, setBookState] = useState<{
    key: string;
    book: HyperliquidBook | null;
    error: string | null;
  }>({ key: "", book: null, error: null });

  const [intents, setIntents] = useState<OrderIntent[]>([]);
  const [intentsLoaded, setIntentsLoaded] = useState(false);
  const [intentsError, setIntentsError] = useState<string | null>(null);
  const [intentsRetry, setIntentsRetry] = useState(0);
  const [activeIntent, setActiveIntent] = useState<OrderIntent | null>(null);

  const [busy, setBusy] = useState<"preview" | null>(null);
  const [signingStage, setSigningStage] = useState<SigningStage>(null);
  const [intentAction, setIntentAction] = useState<IntentActionState | null>(null);
  const [ticketError, setTicketError] = useState<string | null>(null);
  const [ticketInfo, setTicketInfo] = useState<string | null>(null);
  const [submitMessage, setSubmitMessage] = useState<string | null>(null);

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

  /* ---- Public capability declaration (available signed out too) ---- */
  useEffect(() => {
    const controller = new AbortController();
    api
      .executionCapabilities(controller.signal)
      .then((response) => {
        setCapabilities(response.data);
        setCapabilitiesError(null);
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setCapabilitiesError(errorMessage(error));
      });
    return () => controller.abort();
  }, [capabilitiesRetry]);

  /* ---- Hyperliquid public mid for the selected network ---- */
  useEffect(() => {
    let active = true;
    let inFlight = false;
    let controller = new AbortController();

    const load = async () => {
      if (inFlight || document.visibilityState !== "visible") return;
      inFlight = true;
      controller = new AbortController();
      try {
        // Public reference read through the API so the browser never
        // depends on Hyperliquid's cross-origin preflight behavior.
        const response = await api.venueMid(symbol, network, controller.signal);
        if (!active) return;
        const quote = response.data;
        const mid = Number(quote.mid);
        const at = Date.parse(quote.retrieved_at);
        if (!Number.isFinite(mid) || mid <= 0 || !Number.isFinite(at)) {
          throw new Error(`Hyperliquid ${network} returned an unreadable mid reference.`);
        }
        setMidState({
          key: `${network}:${symbol}`,
          asset: quote.asset,
          mid,
          at,
          source: quote.source,
          error: null,
        });
      } catch (error) {
        if (!active) return;
        if (error instanceof DOMException && error.name === "AbortError") return;
        setMidState({
          key: `${network}:${symbol}`,
          asset: null,
          mid: null,
          at: null,
          source: null,
          error: errorMessage(error),
        });
      } finally {
        inFlight = false;
      }
    };

    void load();
    const timer = window.setInterval(() => void load(), 15_000);
    return () => {
      active = false;
      window.clearInterval(timer);
      controller.abort();
    };
  }, [symbol, network]);

  /* ---- Mainnet authorization (session-scoped, never assumed) ---- */
  useEffect(() => {
    if (!signedIn) {
      // Intentional reset: never show a previous session's mainnet
      // authorization after sign-out.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setMainnetAuth(null);
      return;
    }
    const controller = new AbortController();
    api
      .mainnetAuthorization(controller.signal)
      .then((response) => {
        setMainnetAuth(response.data);
        setMainnetAuthError(null);
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setMainnetAuthError(errorMessage(error));
      });
    return () => controller.abort();
  }, [signedIn, mainnetAuthRetry]);

  /* ---- Session-scoped wallet links and recent intents ---- */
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
    if (!signedIn) return;
    const controller = new AbortController();
    api
      .orderIntents(10, controller.signal)
      .then((response) => {
        setIntents(response.data.intents);
        setIntentsError(null);
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setIntentsError(errorMessage(error));
      })
      .finally(() => {
        if (!controller.signal.aborted) setIntentsLoaded(true);
      });
    return () => controller.abort();
  }, [signedIn, intentsRetry]);

  const mergeIntent = (intent: OrderIntent) => {
    setIntents((previous) =>
      [intent, ...previous.filter((item) => item.id !== intent.id)].slice(0, 10),
    );
  };

  const currentMid = midState.key === `${network}:${symbol}` ? midState : null;
  const trackedLimit = currentMid?.mid != null ? formatInputDecimal(currentMid.mid) : "";
  const limitValue = limitDraft ?? trackedLimit;
  const testnetNet = capabilities?.networks.find((item) => item.id === "testnet") ?? null;
  const mainnetNet = capabilities?.networks.find((item) => item.id === "mainnet") ?? null;
  const testnetDisabled = capabilities != null && testnetNet?.enabled === false;
  const venueTestnet =
    capabilities?.venues.find((item) => item.id === "hyperliquid")?.networks.testnet ?? null;
  const mainnetGates = mainnetAuth?.gates ?? mainnetNet?.gates ?? [];
  const pendingGates = mainnetGates.filter((gate) => gate.status !== "complete").length;
  const faucetUrl = venueTestnet?.faucet_url || DEFAULT_FAUCET_URL;
  const activeWallet = wallets.find((item) => item.id === selectedWalletId) ?? wallets[0] ?? null;
  const fresh = at != null && (now === 0 || now - at < 30_000);
  const isMainnet = network === "mainnet";
  const mainnetAuthorized =
    mainnetAuth?.authorized === true && mainnetAuth.deployment_enabled !== false;
  const networkBlocked = isMainnet ? !mainnetAuthorized : testnetDisabled;
  const maxNotional = isMainnet
    ? (mainnetAuth?.limits.mainnet_max_notional_usd ??
      capabilities?.risk_limits.mainnet_max_notional_usd ??
      0)
    : (capabilities?.risk_limits.testnet_max_notional_usd ?? 0);

  /* ---- Open position for trigger orders (reduce-only, symbol-scoped) ---- */
  const venueSymbolBase = symbol.trim().toUpperCase().split("-")[0] || symbol.trim().toUpperCase();
  const accountMatches =
    accountSnapshot != null &&
    activeWallet != null &&
    sameAddress(accountSnapshot.wallet.address, activeWallet.address) &&
    accountSnapshot.network === network;
  const accountPending = Boolean(signedIn && activeWallet && !accountMatches && !accountError);
  const activePosition =
    accountMatches && accountSnapshot
      ? findOpenPosition(accountSnapshot, [
          venueSymbolBase,
          symbol,
          currentMid?.asset ?? "",
        ])
      : null;
  const triggerSide: Side | null = activePosition ? (activePosition.long ? "sell" : "buy") : null;
  const triggerSizeKey = activePosition
    ? `${activeWallet?.id ?? ""}:${network}:${activePosition.coin}:${activePosition.szi}`
    : "";
  const triggerSizeValue =
    triggerSizeDraft != null && triggerSizeDraft.key === triggerSizeKey
      ? triggerSizeDraft.value
      : (activePosition?.absSize ?? "");
  const triggerPriceNumber =
    positiveDecimal(triggerPriceInput) != null ? Number(triggerPriceInput) : null;
  const triggerSizeNumber =
    positiveDecimal(triggerSizeValue) != null ? Number(triggerSizeValue) : null;
  const triggerSizeDisplay = triggerSizeValue
    .trim()
    .replace(/(\.\d*?)0+$/, "$1")
    .replace(/\.$/, "");
  const triggerNotionalNumber =
    triggerPriceNumber != null && triggerSizeNumber != null
      ? triggerPriceNumber * triggerSizeNumber
      : null;
  // Mirrors the server's 10% market-on-trigger guard for display only; the
  // preview's server-computed guard price is authoritative.
  const triggerGuardNumber =
    triggerPriceNumber != null && triggerSide != null
      ? triggerPriceNumber * (triggerSide === "sell" ? 0.9 : 1.1)
      : null;

  /* ---- Real venue account for the selected wallet (positions, PnL, orders) ---- */
  useEffect(() => {
    if (!signedIn || !activeWallet) {
      // Intentional reset: never show an account snapshot for a different
      // wallet or network.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setAccountSnapshot(null);
      onAccountSnapshot?.(null);
      return;
    }
    const controller = new AbortController();
    api
      .venueAccount(activeWallet.id, network, controller.signal)
      .then((response) => {
        setAccountSnapshot(response.data);
        onAccountSnapshot?.(response.data);
        setAccountError(null);
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setAccountError(errorMessage(error));
      });
    return () => controller.abort();
  }, [signedIn, activeWallet, network, accountRetry, onAccountSnapshot]);

  // Venue-reported realized PnL over the fills and funding entries the
  // account read returned. Trading PnL (closedPnl - fees) and funding are
  // reported separately, never blended into one unexplained number.
  const fillSummary = useMemo(() => {
    const fills = accountSnapshot?.fills.fills ?? [];
    let realized = 0;
    let fees = 0;
    for (const fill of fills) {
      realized += Number(fill.closedPnl || 0);
      fees += Number(fill.fee || 0);
    }
    const fundingEntries = accountSnapshot?.funding?.entries ?? [];
    let funding = 0;
    let fundingCount = 0;
    for (const entry of fundingEntries) {
      const amount = Number(entry.delta?.usdc);
      if (Number.isFinite(amount)) {
        funding += amount;
        fundingCount += 1;
      }
    }
    return {
      count: fills.length,
      realized,
      fees,
      net: realized - fees,
      funding,
      fundingCount,
      fundingUnavailable: accountSnapshot?.funding?.unavailable === true,
    };
  }, [accountSnapshot]);

  /* ---- Public L2 order book for the selected network ---- */
  useEffect(() => {
    const coin = currentMid?.asset;
    if (!coin) return;
    let active = true;
    const load = async () => {
      try {
        const book = await fetchHyperliquidBook(coin, network);
        if (active) setBookState({ key: `${network}:${coin}`, book, error: null });
      } catch (error) {
        if (active) {
          setBookState({ key: `${network}:${coin}`, book: null, error: errorMessage(error) });
        }
      }
    };
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, 3_000);
    return () => {
      active = false;
      if (timer) window.clearInterval(timer);
    };
  }, [currentMid?.asset, network]);

  /* ---- Estimates (server-side intent is authoritative) ---- */
  const limitNumber = positiveDecimal(limitValue) != null ? Number(limitValue) : null;
  const sizeNumber = positiveDecimal(sizeInput) != null ? Number(sizeInput) : null;
  const notionalNumber = positiveDecimal(notionalInput) != null ? Number(notionalInput) : null;
  const leverageNumber = positiveDecimal(leverageInput) != null ? Number(leverageInput) : null;
  const estNotional =
    sizeMode === "size"
      ? sizeNumber != null && limitNumber != null
        ? sizeNumber * limitNumber
        : null
      : notionalNumber;
  const estSize =
    sizeMode === "size"
      ? sizeNumber
      : notionalNumber != null && limitNumber != null
        ? notionalNumber / limitNumber
        : null;
  const estMargin =
    estNotional != null && leverageNumber != null && leverageNumber >= 1
      ? estNotional / leverageNumber
      : null;

  /* ---- Active intent derived state ---- */
  const activeExpiresMs = activeIntent ? Date.parse(activeIntent.expires_at) : NaN;
  const secondsLeft =
    activeIntent && activeIntent.status === "awaiting_signature" && now > 0 && Number.isFinite(activeExpiresMs)
      ? Math.max(0, Math.ceil((activeExpiresMs - now) / 1000))
      : null;
  const activeExpired =
    activeIntent?.status === "awaiting_signature" && secondsLeft !== null && secondsLeft <= 0;
  const intentWalletLinked = activeIntent
    ? wallets.some(
        (wallet) =>
          wallet.id === activeIntent.wallet.link_id &&
          sameAddress(wallet.address, activeIntent.wallet.address),
      )
    : false;
  const signingActive = signingStage !== null;

  const previewOrder = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || signingActive) return;
    setTicketError(null);
    setTicketInfo(null);
    setSubmitMessage(null);
    if (!signedIn) {
      setTicketError("Sign in to preview an order intent.");
      return;
    }
    if (!activeWallet) {
      setTicketError("Link and verify a wallet before previewing an order.");
      return;
    }
    if (networkBlocked) {
      setTicketError(
        isMainnet
          ? "Mainnet execution is not authorized for this account. An owner authorization is required."
          : "Testnet execution is disabled in this deployment.",
      );
      return;
    }
    let payload: CreateOrderIntentRequest;
    if (orderType === "trigger") {
      if (!activePosition || !triggerSide) {
        setTicketError(
          `No open ${symbol} position on this wallet and ${network}. Trigger orders are reduce-only and need an existing position to protect.`,
        );
        return;
      }
      const triggerRaw = positiveDecimal(triggerPriceInput);
      if (!triggerRaw) {
        setTicketError("Enter a positive decimal trigger price.");
        return;
      }
      const triggerSize = positiveDecimal(triggerSizeValue);
      if (!triggerSize) {
        setTicketError("Enter a positive base-asset size to close.");
        return;
      }
      payload = {
        venue: "hyperliquid",
        network,
        wallet_link_id: activeWallet.id,
        symbol,
        side: triggerSide,
        order_type: "trigger",
        size: triggerSize,
        trigger_kind: triggerKind,
        trigger_px: triggerRaw,
        reduce_only: true,
      };
    } else {
      const marketPrice =
        orderType === "market" && currentMid?.mid != null
          ? formatInputDecimal(currentMid.mid * (side === "buy" ? 1.005 : 0.995))
          : null;
      const limitRaw = orderType === "market" ? marketPrice : positiveDecimal(limitValue);
      if (!limitRaw) {
        setTicketError(
          orderType === "market"
            ? `A ${network} mid is required to price a market order.`
            : "Enter a positive decimal limit price.",
        );
        return;
      }
      const amountRaw =
        sizeMode === "size" ? positiveDecimal(sizeInput) : positiveDecimal(notionalInput);
      if (!amountRaw) {
        setTicketError(
          sizeMode === "size"
            ? "Enter a positive base-asset size."
            : "Enter a positive USD notional.",
        );
        return;
      }
      let leverage: number | undefined;
      if (leverageInput.trim()) {
        const parsed = Number(leverageInput.trim());
        if (!Number.isFinite(parsed) || parsed < 1 || parsed > 100) {
          setTicketError("Leverage preview must be a number between 1 and 100.");
          return;
        }
        leverage = parsed;
      }
      payload = {
        venue: "hyperliquid",
        network,
        wallet_link_id: activeWallet.id,
        symbol,
        side,
        order_type: orderType,
        time_in_force: orderType === "market" ? "Ioc" : tif,
        limit_price: limitRaw,
        reduce_only: reduceOnly,
        ...(sizeMode === "size" ? { size: amountRaw } : { notional_usd: amountRaw }),
        ...(leverage != null ? { leverage } : {}),
      };
    }
    setBusy("preview");
    try {
      const response = await api.createOrderIntent(payload);
      const intent = response.data.intent;
      setActiveIntent(intent);
      mergeIntent(intent);
      setTicketInfo(
        intent.risk_passed
          ? "Risk checks passed. Review the immutable preview below, then sign the order in your browser wallet."
          : "Risk checks failed — this intent cannot be signed. Adjust the ticket and preview again.",
      );
    } catch (error) {
      setTicketError(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const signAndSubmit = async () => {
    const intent = activeIntent;
    if (
      !intent ||
      intent.status !== "awaiting_signature" ||
      !intent.risk_passed ||
      signingActive ||
      busy
    ) {
      return;
    }
    setTicketError(null);
    setTicketInfo(null);
    setSubmitMessage(null);
    const expiresMs = Date.parse(intent.expires_at);
    if (Number.isFinite(expiresMs) && expiresMs <= Date.now()) {
      setTicketError("This intent has expired. Preview a new order.");
      try {
        const refreshed = await api.orderIntent(intent.id);
        mergeIntent(refreshed.data.intent);
        setActiveIntent(refreshed.data.intent);
      } catch {
        // The expiry message is already displayed.
      }
      return;
    }
    const preview = intent.action_preview;
    const request = preview.request;
    if (!preview.available || !preview.action || !request) {
      setTicketError("The signing payload is unavailable for this intent. Preview a new order.");
      return;
    }
    const orderTypePayload =
      "trigger" in request.t
        ? {
            trigger: {
              isMarket: request.t.trigger.isMarket,
              triggerPx: request.t.trigger.triggerPx,
              tpsl: request.t.trigger.tpsl,
            },
          }
        : { limit: { tif: request.t.limit.tif } };
    const params: HyperliquidOrderParams = {
      orders: [
        {
          a: request.a,
          b: request.b,
          p: request.p,
          s: request.s,
          r: request.r,
          t: orderTypePayload,
          c: request.c as `0x${string}`,
        },
      ],
      grouping: "na",
    };

    let phase: "preflight" | "signing" | "recording" = "preflight";
    try {
      const provider = getSigningWallet();
      setSigningStage("preflight");
      const latest = await api.wallets(false);
      const latestWallets = latest.data.wallets;
      setWallets(latestWallets);
      const stillLinked = latestWallets.some(
        (wallet) =>
          wallet.id === intent.wallet.link_id && sameAddress(wallet.address, intent.wallet.address),
      );
      if (!stillLinked) {
        setTicketError(
          "The wallet link for this intent was revoked. It cannot be signed; preview a new order with an active wallet.",
        );
        return;
      }
      const connected = await getConnectedWallet(provider, false);
      if (!sameAddress(connected.address, intent.wallet.address)) {
        setTicketError(
          `Active wallet ${shortAddress(connected.address)} does not match the linked address ` +
            `${shortAddress(intent.wallet.address)}. Switch accounts in your wallet and try again.`,
        );
        return;
      }
      phase = "signing";
      setSigningStage("signing");
      const result = await submitHyperliquidOrder(provider, connected.address, params, intent.network);
      if (!result.acceptedBySdk && result.stage === "wallet") {
        setTicketError(`${result.message} You can retry this intent before it expires.`);
        return;
      }
      phase = "recording";
      setSigningStage("recording");
      const outcome: "ok" | "error" | "unknown" = result.acceptedBySdk
        ? "ok"
        : result.stage === "venue"
          ? "error"
          : "unknown";
      const venueResponse = result.venueResponse ?? {
        error: result.message,
        stage: result.stage,
      };
      try {
        const recorded = await api.submitOrderIntent(intent.id, outcome, venueResponse);
        const updated = recorded.data.intent;
        mergeIntent(updated);
        setActiveIntent(updated);
        if (outcome === "ok") {
          setSubmitMessage(
            `Browser-reported venue acceptance recorded. Intent status: ${STATUS_LABEL[updated.status]} · ` +
              `venue reconciliation: ${updated.reconciliation?.status ?? "unavailable"}.`,
          );
        } else if (outcome === "error") {
          setSubmitMessage(
            `The venue rejected the signed request: ${updated.rejection_message ?? result.message}`,
          );
        } else {
          setSubmitMessage(
            "The signed request left the browser but no venue response arrived. Intent status is " +
              "SUBMISSION UNKNOWN until reconciled at the venue by cloid.",
          );
        }
      } catch (recordError) {
        const code = apiErrorCode(recordError);
        setTicketError(
          `The wallet signing call finished, but recording the result with Klurien failed ` +
            `(${errorMessage(recordError)}${code ? ` · ${code}` : ""}). Check your Hyperliquid ${intent.network} ` +
            "account and this intent's history before retrying; the order may exist at the venue.",
        );
        try {
          const refreshed = await api.orderIntent(intent.id);
          mergeIntent(refreshed.data.intent);
          setActiveIntent(refreshed.data.intent);
        } catch {
          // Keep the recording error visible.
        }
      }
    } catch (error) {
      setTicketError(errorMessage(error));
      if (phase === "recording") {
        setTicketError(
          "The order may have been sent to the venue, but the submission result could not be completed. " +
            `Check your Hyperliquid account and reconcile this intent before retrying (${errorMessage(error)}).`,
        );
      }
    } finally {
      setSigningStage(null);
    }
  };

  const cancelIntent = async (id: string) => {
    if (intentAction) return;
    setIntentAction({ id, action: "cancel" });
    setTicketError(null);
    setSubmitMessage(null);
    try {
      const response = await api.cancelOrderIntent(id);
      const updated = response.data.intent;
      mergeIntent(updated);
      setActiveIntent((previous) => (previous && previous.id === updated.id ? updated : previous));
      setTicketInfo("Intent cancelled before signing. No wallet prompt or onchain action occurred.");
    } catch (error) {
      setTicketError(errorMessage(error));
      if (error instanceof ApiError && error.code === "intent_expired") {
        try {
          const refreshed = await api.orderIntent(id);
          mergeIntent(refreshed.data.intent);
          setActiveIntent((previous) =>
            previous && previous.id === refreshed.data.intent.id ? refreshed.data.intent : previous,
          );
        } catch {
          // The original error remains visible.
        }
      }
    } finally {
      setIntentAction(null);
    }
  };

  const reconcileIntent = async (id: string) => {
    if (intentAction) return;
    setIntentAction({ id, action: "reconcile" });
    setTicketError(null);
    try {
      const response = await api.reconcileOrderIntent(id);
      const updated = response.data.intent;
      mergeIntent(updated);
      setActiveIntent((previous) => (previous && previous.id === updated.id ? updated : previous));
    } catch (error) {
      setTicketError(errorMessage(error));
    } finally {
      setIntentAction(null);
    }
  };

  const cancelAtVenue = async () => {
    const intent = activeIntent;
    if (
      !intent ||
      intent.venue_oid == null ||
      intent.asset_index == null ||
      intentAction ||
      signingActive
    ) {
      return;
    }
    setIntentAction({ id: intent.id, action: "venue-cancel" });
    setTicketError(null);
    setSubmitMessage(null);
    try {
      const provider = getSigningWallet();
      const connected = await getConnectedWallet(provider, false);
      if (!sameAddress(connected.address, intent.wallet.address)) {
        setTicketError(
          `Active wallet ${shortAddress(connected.address)} does not match ${shortAddress(intent.wallet.address)}.`,
        );
        return;
      }
      const result = await cancelHyperliquidOrders(
        provider,
        connected.address,
        { cancels: [{ a: intent.asset_index, o: intent.venue_oid }] },
        intent.network,
      );
      if (!result.acceptedBySdk && result.stage === "wallet") {
        setTicketError(result.message);
        return;
      }
      const outcome: "ok" | "error" | "unknown" = result.acceptedBySdk
        ? "ok"
        : result.stage === "venue"
          ? "error"
          : "unknown";
      const response = await api.venueCancelOrderIntent(intent.id, outcome, result.venueResponse ?? {
        error: result.message,
        stage: result.stage,
      });
      const updated = response.data.intent;
      mergeIntent(updated);
      setActiveIntent(updated);
      setSubmitMessage(
        `Venue cancel ${outcome === "ok" ? "reported accepted" : outcome === "error" ? "rejected" : "outcome unknown"}. ` +
          `Intent status: ${STATUS_LABEL[updated.status]} · reconciliation: ${updated.reconciliation?.status ?? "unavailable"}.`,
      );
    } catch (error) {
      setTicketError(errorMessage(error));
    } finally {
      setIntentAction(null);
    }
  };

  const applyLeverage = async () => {
    const intent = activeIntent;
    if (
      !intent ||
      intent.asset_index == null ||
      intent.leverage == null ||
      intentAction ||
      signingActive
    ) {
      return;
    }
    setIntentAction({ id: intent.id, action: "leverage" });
    setTicketError(null);
    setTicketInfo(null);
    try {
      const provider = getSigningWallet();
      const connected = await getConnectedWallet(provider, false);
      if (!sameAddress(connected.address, intent.wallet.address)) {
        setTicketError(
          `Active wallet ${shortAddress(connected.address)} does not match ${shortAddress(intent.wallet.address)}.`,
        );
        return;
      }
      const result = await setHyperliquidLeverage(
        provider,
        connected.address,
        { asset: intent.asset_index, isCross: true, leverage: Number(intent.leverage) },
        intent.network,
      );
      if (result.acceptedBySdk) {
        setTicketInfo(
          `Venue leverage update for ${intent.venue_asset ?? intent.symbol} to ${intent.leverage}× cross was accepted by the SDK. The venue account is the source of truth.`,
        );
      } else {
        setTicketError(result.message);
      }
    } catch (error) {
      setTicketError(errorMessage(error));
    } finally {
      setIntentAction(null);
    }
  };

  const cancelOpenOrder = async (order: {
    coin: string;
    oid: number;
    asset_index?: number | null;
  }) => {
    if (openOrderCancel || order.asset_index == null || !activeWallet) return;
    setOpenOrderCancel(String(order.oid));
    setTicketError(null);
    try {
      const provider = getSigningWallet();
      const connected = await getConnectedWallet(provider, false);
      if (!sameAddress(connected.address, activeWallet.address)) {
        setTicketError(
          `Active wallet ${shortAddress(connected.address)} does not match ${shortAddress(activeWallet.address)}.`,
        );
        return;
      }
      const result = await cancelHyperliquidOrders(
        provider,
        connected.address,
        { cancels: [{ a: order.asset_index, o: order.oid }] },
        network,
      );
      if (result.acceptedBySdk) {
        setTicketInfo(`Cancel for ${order.coin} oid ${order.oid} was accepted by the SDK. Refreshing the account.`);
        setAccountRetry((value) => value + 1);
      } else {
        setTicketError(result.message);
      }
    } catch (error) {
      setTicketError(errorMessage(error));
    } finally {
      setOpenOrderCancel(null);
    }
  };

  const refreshIntent = async (id: string) => {
    if (intentAction) return;
    setIntentAction({ id, action: "refresh" });
    setTicketError(null);
    try {
      const response = await api.orderIntent(id);
      const updated = response.data.intent;
      mergeIntent(updated);
      setActiveIntent((previous) => (previous && previous.id === updated.id ? updated : previous));
    } catch (error) {
      setTicketError(errorMessage(error));
    } finally {
      setIntentAction(null);
    }
  };

  const dismissActive = () => {
    setActiveIntent(null);
    setTicketError(null);
    setTicketInfo(null);
    setSubmitMessage(null);
  };

  const resumeIntent = (intent: OrderIntent) => {
    setActiveIntent(intent);
    setTicketError(null);
    setSubmitMessage(null);
    setTicketInfo(null);
    void refreshIntent(intent.id);
  };

  const selectOrderType = (next: OrderType) => {
    setOrderType(next);
    setTicketError(null);
    setTicketInfo(null);
  };

  const protectPosition = (coin: string) => {
    const targetSymbol = coin.includes("-")
      ? coin.toUpperCase()
      : `${coin.toUpperCase()}-USD`;
    if (targetSymbol !== symbol.toUpperCase()) {
      setTriggerPriceInput("");
      setTriggerSizeDraft(null);
      onSelectSymbol?.(targetSymbol);
    }
    setOrderType("trigger");
    setTriggerKind("sl");
    setTicketError(null);
    setTicketInfo(null);
    setSubmitMessage(null);
  };

  const previewing = busy === "preview";
  const controlsDisabled = previewing || signingActive;
  const effectiveRailTab: RailTab = signedIn ? railTab : "ticket";
  const signButtonLabel =
    signingStage === "preflight"
      ? "Checking wallet link…"
      : signingStage === "signing"
        ? "Confirm signature in wallet…"
        : signingStage === "recording"
          ? "Recording & reconciling…"
          : activeIntent?.network === "mainnet"
            ? "Sign & submit mainnet order · real funds"
            : "Sign & submit testnet order";
  const activeReconciliation = activeIntent ? reconciliationLine(activeIntent) : null;
  const activeAction = activeIntent && intentAction?.id === activeIntent.id ? intentAction.action : null;

  return (
    <aside className="trade-rail" aria-label="Order ticket and account">
      <header className="trade-rail-head">
        <div className="trade-rail-title">
          <span className="trade-rail-venue">HYPERLIQUID {network.toUpperCase()} TICKET</span>
          <em>{symbol}</em>
        </div>
        <div className="trade-network" role="group" aria-label="Trading network">
          <button
            type="button"
            className={!isMainnet ? "trade-network-active" : ""}
            onClick={() => setNetwork("testnet")}
            disabled={controlsDisabled}
            aria-pressed={!isMainnet}
          >
            TESTNET · MOCK
          </button>
          <button
            type="button"
            className={isMainnet ? "trade-network-active" : "trade-network-locked"}
            title={
              mainnetAuthorized
                ? "Owner-authorized real-money mainnet execution."
                : (mainnetNet?.reason ?? "Mainnet requires an owner authorization.")
            }
            onClick={() => setNetwork("mainnet")}
            disabled={controlsDisabled}
            aria-pressed={isMainnet}
          >
            MAINNET · REAL{mainnetAuthorized ? "" : " · LOCKED"}
          </button>
        </div>
        <div className="trade-rail-status">
          <span className={`trade-rail-net ${isMainnet ? "is-mainnet" : "is-testnet"}`}>
            {isMainnet ? "MAINNET · REAL" : "TESTNET · MOCK"}
          </span>
          <span className="trade-rail-wallet">
            {activeWallet
              ? shortAddress(activeWallet.address)
              : signedIn
                ? "No verified wallet"
                : "Signed out"}
          </span>
          {accountSnapshot?.perps.state.marginSummary?.accountValue != null ? (
            <span className="trade-rail-equity">
              ${formatCompact(Number(accountSnapshot.perps.state.marginSummary.accountValue))}
            </span>
          ) : null}
        </div>
      </header>

      {signedIn ? (
        <div className="trade-rail-tabs" role="tablist" aria-label="Trading rail sections">
          {RAIL_TABS.map((item) => (
            <button
              key={item.id}
              role="tab"
              aria-selected={effectiveRailTab === item.id}
              className={`trade-rail-tab ${effectiveRailTab === item.id ? "is-active" : ""}`}
              onClick={() => setRailTab(item.id)}
              title={item.hint}
            >
              {item.label}
            </button>
          ))}
        </div>
      ) : null}

      <div
        className="trade-rail-body"
        role="tabpanel"
        aria-label={`${RAIL_TABS.find((item) => item.id === effectiveRailTab)?.label ?? "Ticket"} section`}
      >
      {effectiveRailTab === "ticket" ? (
        <>
      {/* -------------------------------------------------- Session gates */}
      {!signedIn ? (
        <section className="trade-panel">
          <div className="trade-panel-head">
            <span>SIGN-IN REQUIRED</span>
            <em>Session</em>
          </div>
          <p className="trade-note">
            Sign in to link and verify a wallet, preview risk-checked limit or market orders and sign
            with your verified wallet — a browser extension or Klurien Wallet. Klurien servers never
            ask for or receive seed phrases or private keys.
          </p>
          <button className="state-action trade-signin" onClick={onRequestSignIn}>
            Sign in
          </button>
        </section>
      ) : capabilitiesError && !capabilities ? (
        <section className="trade-panel">
          <div className="trade-panel-head">
            <span>Execution capabilities unavailable</span>
            <em>Error</em>
          </div>
          <div className="trade-error" role="alert">
            <b>Cannot confirm execution gates</b>
            <span>{capabilitiesError}</span>
          </div>
          <button
            className="workspace-action"
            onClick={() => {
              setCapabilitiesError(null);
              setCapabilitiesRetry((value) => value + 1);
            }}
          >
            Retry
          </button>
        </section>
      ) : !capabilities ? (
        <section className="trade-panel">
          <div className="trade-panel-head">
            <span>Reading execution gates</span>
            <em>Preflight</em>
          </div>
          <p className="trade-note">Loading declared execution capabilities and limits…</p>
        </section>
      ) : networkBlocked ? (
        <section className="trade-panel">
          <div className="trade-panel-head">
            <span>{isMainnet ? "MAINNET NOT AUTHORIZED" : "Testnet execution disabled"}</span>
            <em>{isMainnet ? "Owner authorization" : "Deployment"}</em>
          </div>
          {isMainnet ? (
            <>
              <p className="trade-note">
                Real-money mainnet execution requires an explicit owner authorization recorded for
                your account. It is not enabled by configuration. The review gates remain listed
                below; an authorization records an owner decision, not completed external audits.
              </p>
              {mainnetAuthError ? (
                <div className="trade-error" role="alert">
                  <b>Could not read authorization</b>
                  <span>{mainnetAuthError}</span>
                  <button
                    className="workspace-action"
                    onClick={() => {
                      setMainnetAuthError(null);
                      setMainnetAuthRetry((value) => value + 1);
                    }}
                  >
                    Retry
                  </button>
                </div>
              ) : null}
              <p className="trade-note">
                An administrator can grant it in Admin Center → Mainnet authorization. Testnet
                remains fully available.
              </p>
            </>
          ) : (
            <p className="trade-note">
              Testnet execution is disabled by this deployment&apos;s configuration. No order intent
              can be created.
            </p>
          )}
        </section>
      ) : !walletsLoaded ? (
        <section className="trade-panel">
          <div className="trade-panel-head">
            <span>Reading verified wallets</span>
            <em>Session</em>
          </div>
          <p className="trade-note">Loading verified wallet links…</p>
        </section>
      ) : walletsError && wallets.length === 0 ? (
        <section className="trade-panel">
          <div className="trade-panel-head">
            <span>Wallet links unavailable</span>
            <em>Error</em>
          </div>
          <div className="trade-error" role="alert">
            <b>Could not load wallets</b>
            <span>{walletsError}</span>
          </div>
          <button
            className="workspace-action"
            onClick={() => {
              setWalletsLoaded(false);
              void refreshWallets();
            }}
          >
            Retry
          </button>
        </section>
      ) : wallets.length === 0 ? (
        <section className="trade-panel">
          <div className="trade-panel-head">
            <span>VERIFIED WALLET REQUIRED</span>
            <em>Non-custodial</em>
          </div>
          <p className="trade-note">
            Link and verify a wallet address first. Linking proves you control the public address
            with a free single-use signature; it does not authorize trading or give Klurien access
            to keys or funds.
          </p>
          <button className="workspace-action" onClick={onOpenWallet}>
            Open wallet
          </button>
        </section>
      ) : (
        <section className="trade-panel">
          <div className="trade-panel-head">
            <span>
              {network === "mainnet" ? "Mainnet" : "Testnet"}{" "}
              {orderType === "trigger" ? "stop / take-profit" : `${orderType} order`}
            </span>
            <em>
              {orderType === "trigger"
                ? activePosition
                  ? `Close ${activePosition.long ? "long" : "short"} · reduce-only`
                  : "Reduce-only"
                : side === "buy"
                  ? "Buy / long"
                  : "Sell / short"}
            </em>
          </div>

          <label className="trade-field">
            <span>Signing wallet · verified link</span>
            <select
              value={activeWallet?.id ?? ""}
              onChange={(event) => setSelectedWalletId(event.target.value)}
              disabled={controlsDisabled}
            >
              {wallets.map((wallet) => (
                <option key={wallet.id} value={wallet.id}>
                  {wallet.label
                    ? `${wallet.label} · ${shortAddress(wallet.address)}`
                    : shortAddress(wallet.address)}
                </option>
              ))}
            </select>
          </label>

          <div className="trade-toggle trade-toggle-three" role="group" aria-label="Order type">
            <button
              type="button"
              className={orderType === "limit" ? "is-active" : ""}
              onClick={() => selectOrderType("limit")}
              aria-pressed={orderType === "limit"}
              disabled={controlsDisabled}
            >
              Limit
            </button>
            <button
              type="button"
              className={orderType === "market" ? "is-active" : ""}
              onClick={() => selectOrderType("market")}
              aria-pressed={orderType === "market"}
              disabled={controlsDisabled}
            >
              Market · IOC
            </button>
            <button
              type="button"
              className={orderType === "trigger" ? "is-active" : ""}
              onClick={() => selectOrderType("trigger")}
              aria-pressed={orderType === "trigger"}
              disabled={controlsDisabled}
            >
              Stop / TP
            </button>
          </div>

          {orderType === "trigger" ? (
            accountPending ? (
              <p className="trade-note">Reading {symbol} position from your venue account…</p>
            ) : !activePosition ? (
              <div className="trade-trigger-empty" role="status">
                <b>No open {symbol} position</b>
                <span>
                  {accountError
                    ? `The venue account could not be read: ${accountError}`
                    : `Trigger orders are reduce-only and can only protect an existing ${symbol} position on this wallet and network.`}
                </span>
                {accountError ? (
                  <button
                    type="button"
                    className="workspace-action"
                    onClick={() => {
                      setAccountError(null);
                      setAccountRetry((value) => value + 1);
                    }}
                    disabled={controlsDisabled}
                  >
                    Retry account read
                  </button>
                ) : null}
              </div>
            ) : (
              <>
                <div className="trade-trigger-position">
                  <div>
                    <span>Position to reduce</span>
                    <b>
                      {activePosition.coin} · {activePosition.long ? "Long" : "Short"}{" "}
                      {activePosition.absSize}
                      {activePosition.entryPx != null &&
                      Number.isFinite(Number(activePosition.entryPx))
                        ? ` @ ${formatPrice(Number(activePosition.entryPx), "price")}`
                        : ""}
                    </b>
                  </div>
                  <em
                    className={
                      Number(activePosition.unrealizedPnl) >= 0 ? "value-up" : "value-down"
                    }
                  >
                    uPnL {signedUsd(Number(activePosition.unrealizedPnl))}
                  </em>
                </div>

                <div className="trade-toggle" role="group" aria-label="Trigger type">
                  <button
                    type="button"
                    className={triggerKind === "tp" ? "is-active is-long" : ""}
                    onClick={() => setTriggerKind("tp")}
                    aria-pressed={triggerKind === "tp"}
                    disabled={controlsDisabled}
                  >
                    Take profit
                  </button>
                  <button
                    type="button"
                    className={triggerKind === "sl" ? "is-active is-short" : ""}
                    onClick={() => setTriggerKind("sl")}
                    aria-pressed={triggerKind === "sl"}
                    disabled={controlsDisabled}
                  >
                    Stop loss
                  </button>
                </div>

                <div className="trade-field-block">
                  <label className="trade-field">
                    <span>Trigger price · Hyperliquid mark</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      autoComplete="off"
                      spellCheck={false}
                      value={triggerPriceInput}
                      placeholder="Enter trigger price"
                      onChange={(event) => setTriggerPriceInput(event.target.value)}
                      disabled={controlsDisabled}
                    />
                  </label>
                  <small className="trade-field-hint">
                    {activePosition.long
                      ? triggerKind === "tp"
                        ? "Take-profit for a long triggers above the venue mark."
                        : "Stop-loss for a long triggers below the venue mark."
                      : triggerKind === "tp"
                        ? "Take-profit for a short triggers below the venue mark."
                        : "Stop-loss for a short triggers above the venue mark."}{" "}
                    Hyperliquid evaluates triggers against mark price
                    {currentMid?.mid != null
                      ? ` (mid reference ${formatPrice(currentMid.mid, "price")})`
                      : ""}
                    ; preview checks it live.
                  </small>
                </div>

                <div className="trade-field-block">
                  <div className="trade-field-row">
                    <label className="trade-field trade-grow">
                      <span>Size to close · {activePosition.coin}</span>
                      <input
                        type="text"
                        inputMode="decimal"
                        autoComplete="off"
                        spellCheck={false}
                        value={triggerSizeValue}
                        onChange={(event) =>
                          setTriggerSizeDraft({ key: triggerSizeKey, value: event.target.value })
                        }
                        disabled={controlsDisabled}
                      />
                    </label>
                    <button
                      type="button"
                      className="workspace-action trade-inline-action"
                      onClick={() => setTriggerSizeDraft(null)}
                      disabled={controlsDisabled || triggerSizeValue === activePosition.absSize}
                    >
                      Full position
                    </button>
                  </div>
                  <small className="trade-field-hint">
                    Reduce-only, up to {activePosition.absSize} {activePosition.coin} (
                    {activePosition.long ? "sell" : "buy"} to close). Partial closes are allowed if
                    they respect venue lot precision.
                  </small>
                </div>

                <div className="trade-estimate">
                  <div>
                    <span>Closing side</span>
                    <b>{activePosition.long ? "Sell · long" : "Buy · short"}</b>
                  </div>
                  <div>
                    <span>Size</span>
                    <b>
                      {triggerSizeNumber != null ? triggerSizeDisplay : "—"} {activePosition.coin}
                    </b>
                  </div>
                  <div>
                    <span>Worst fill ~</span>
                    <b>{triggerGuardNumber != null ? formatPrice(triggerGuardNumber, "price") : "—"}</b>
                  </div>
                  <div>
                    <span>Notional at trigger</span>
                    <b>
                      {triggerNotionalNumber != null ? `$${formatCompact(triggerNotionalNumber)}` : "—"}
                    </b>
                  </div>
                </div>

                <p className="trade-note">
                  Market-on-trigger: if mark crosses the trigger, the venue executes a market close
                  protected by a server-computed 10% worst-fill limit (
                  {activePosition.long ? "10% below trigger" : "10% above trigger"}). The immutable
                  preview is authoritative.
                </p>
              </>
            )
          ) : (
            <>

          <div className="trade-field-block">
            <div className="trade-field-row">
              <label className="trade-field trade-grow">
                <span>
                  {orderType === "market"
                    ? "Worst acceptable price · 0.5% slippage"
                    : `Limit price · ${network.toUpperCase()} USD`}
                </span>
                <input
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  spellCheck={false}
                  value={
                    orderType === "market"
                      ? currentMid?.mid != null
                        ? formatInputDecimal(currentMid.mid * (side === "buy" ? 1.005 : 0.995))
                        : ""
                      : limitValue
                  }
                  placeholder={currentMid?.mid != null ? trackedLimit : "Enter limit price"}
                  onChange={(event) => setLimitDraft(event.target.value)}
                  onFocus={() => {
                    if (limitDraft === null && trackedLimit) setLimitDraft(trackedLimit);
                  }}
                  disabled={controlsDisabled || orderType === "market"}
                />
              </label>
              <button
                type="button"
                className="workspace-action trade-inline-action"
                onClick={() => setLimitDraft(null)}
                disabled={controlsDisabled || orderType === "market" || currentMid?.mid == null}
              >
                Use mid
              </button>
            </div>
            <small className="trade-field-hint">
              {orderType === "market"
                ? "Hyperliquid has no native market order: this signs an IOC limit at the mid ± 0.5%, your worst acceptable fill. Unfilled size is cancelled."
                : limitDraft === null
                  ? currentMid?.mid != null
                    ? `Tracking the ${network} mid, rounded to 5 significant figures. Click the field to pin a limit price.`
                    : `${network} mid unavailable — enter a limit price manually.`
                  : "Pinned limit price. The order action carries exactly this value."}
            </small>
          </div>

          <div className="trade-toggle" role="group" aria-label="Order side">
            <button
              type="button"
              className={side === "buy" ? "is-active is-long" : ""}
              onClick={() => setSide("buy")}
              aria-pressed={side === "buy"}
              disabled={controlsDisabled}
            >
              Buy / long
            </button>
            <button
              type="button"
              className={side === "sell" ? "is-active is-short" : ""}
              onClick={() => setSide("sell")}
              aria-pressed={side === "sell"}
              disabled={controlsDisabled}
            >
              Sell / short
            </button>
          </div>

          <div className="trade-field-block">
            <div className="trade-field-row">
              <label className="trade-field trade-grow">
                <span>{sizeMode === "size" ? "Order size · base asset" : "Order notional · USD"}</span>
                <input
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  spellCheck={false}
                  value={sizeMode === "size" ? sizeInput : notionalInput}
                  onChange={(event) =>
                    sizeMode === "size"
                      ? setSizeInput(event.target.value)
                      : setNotionalInput(event.target.value)
                  }
                  disabled={controlsDisabled}
                />
              </label>
              <div className="trade-mode-toggle" role="group" aria-label="Size input mode">
                <button
                  type="button"
                  className={sizeMode === "notional" ? "is-active" : ""}
                  onClick={() => setSizeMode("notional")}
                  aria-pressed={sizeMode === "notional"}
                  disabled={controlsDisabled}
                >
                  USD
                </button>
                <button
                  type="button"
                  className={sizeMode === "size" ? "is-active" : ""}
                  onClick={() => setSizeMode("size")}
                  aria-pressed={sizeMode === "size"}
                  disabled={controlsDisabled}
                >
                  QTY
                </button>
              </div>
            </div>
            <small className="trade-field-hint">
              {sizeMode === "notional"
                ? "Notional is converted to base size at the limit price, rounded down to venue lot size."
                : "Size must respect the venue lot precision checked when the intent is previewed."}
            </small>
          </div>

          <div className="trade-estimate">
            <div>
              <span>~ Size</span>
              <b>{estSize != null ? formatPrice(estSize, "price") : "—"}</b>
            </div>
            <div>
              <span>~ Notional</span>
              <b>{estNotional != null ? `$${formatCompact(estNotional)}` : "—"}</b>
            </div>
            <div>
              <span>Margin preview</span>
              <b>{estMargin != null ? `$${formatCompact(estMargin)}` : "—"}</b>
            </div>
            <div>
              <span>Fee / liquidation</span>
              <b>Venue dependent</b>
            </div>
          </div>

          <div className="trade-field-grid">
            <label className="trade-field">
              <span>Time in force</span>
              <select
                value={orderType === "market" ? "Ioc" : tif}
                onChange={(event) => setTif(event.target.value as TimeInForce)}
                disabled={controlsDisabled || orderType === "market"}
              >
                <option value="Gtc">GTC · resting</option>
                <option value="Ioc">IOC · immediate</option>
                <option value="Alo">ALO · post only</option>
              </select>
            </label>
            <label className="trade-field">
              <span>Leverage preview · ×</span>
              <input
                type="text"
                inputMode="decimal"
                autoComplete="off"
                spellCheck={false}
                value={leverageInput}
                onChange={(event) => setLeverageInput(event.target.value)}
                disabled={controlsDisabled}
              />
            </label>
          </div>
          <p className="trade-note">
            Leverage is a margin-preview input; the order action does not change venue leverage.
            After previewing, “Apply leverage” on the intent sets it with a separate wallet-signed
            action. Fees and liquidation prices follow Hyperliquid margin tiers and are not
            estimated by Klurien.
          </p>

          <label className="trade-check">
            <input
              type="checkbox"
              checked={reduceOnly}
              onChange={(event) => setReduceOnly(event.target.checked)}
              disabled={controlsDisabled}
            />
            <span>Reduce only</span>
          </label>
            </>
          )}

          <div className="trade-constraints">
            <span>
              {network} · min ${capabilities.risk_limits.min_notional_usd} · cap $
              {formatCompact(maxNotional)} · TTL {capabilities.risk_limits.intent_ttl_s}s
              {orderType === "trigger" ? " · reduce-only" : ""}
            </span>
          </div>

          <button
            type="submit"
            className="trade-submit"
            onClick={(event) => void previewOrder(event)}
            disabled={
              controlsDisabled ||
              (orderType === "trigger" && (accountPending || !activePosition))
            }
          >
            {previewing ? "Running risk checks…" : "PREVIEW & RISK CHECK"}
          </button>

          {ticketError ? (
            <div className="trade-error" role="alert">
              <b>Order ticket</b>
              <span>{ticketError}</span>
            </div>
          ) : null}
          {ticketInfo ? (
            <div className="trade-info" role="status">
              <b>Next step</b>
              <span>{ticketInfo}</span>
            </div>
          ) : null}
        </section>
      )}

      {/* ------------------------------------------- Active intent panel */}
      {signedIn && activeIntent ? (
        <section className="trade-panel trade-intent-panel" aria-label="Immutable order intent preview">
          <div className="trade-panel-head">
            <span>Immutable intent preview</span>
            <span className={`trade-status-chip ${statusTone(activeIntent.status)}`}>
              {STATUS_LABEL[activeIntent.status]}
            </span>
          </div>

          {activeIntent.symbol.toUpperCase() !== symbol.toUpperCase() ? (
            <p className="trade-field-hint">
              This intent is for {activeIntent.symbol}; the ticket form above targets {symbol}.
            </p>
          ) : null}

          <div className="trade-kv">
            <div>
              <span>Venue / network</span>
              <b>
                {activeIntent.venue} · {activeIntent.network}
              </b>
            </div>
            <div>
              <span>Market</span>
              <b>
                {activeIntent.symbol}
                {activeIntent.venue_asset ? ` → ${activeIntent.venue_asset}` : ""}
              </b>
            </div>
            <div>
              <span>Side / type / tif</span>
              <b>
                {activeIntent.order_type === "trigger"
                  ? `${activeIntent.side === "buy" ? "Buy · closes short" : "Sell · closes long"} · TRIGGER (${activeIntent.trigger_kind === "tp" ? "take-profit" : "stop-loss"})`
                  : `${activeIntent.side === "buy" ? "Buy / long" : "Sell / short"} · ${activeIntent.order_type.toUpperCase()} · ${activeIntent.time_in_force}`}
              </b>
            </div>
            {activeIntent.order_type === "trigger" ? (
              <div>
                <span>Trigger · mark reference</span>
                <b>
                  {activeIntent.trigger_px ?? "—"}
                  {activeIntent.action_preview.trigger?.reference_mark
                    ? ` · mark ${activeIntent.action_preview.trigger.reference_mark}`
                    : ""}
                </b>
              </div>
            ) : null}
            <div>
              <span>
                {activeIntent.order_type === "trigger" ? "Size / worst-fill guard" : "Size / limit"}
              </span>
              <b>
                {activeIntent.size ?? "—"} @ {activeIntent.limit_price}
              </b>
            </div>
            <div>
              <span>
                {activeIntent.order_type === "trigger" ? "Trigger notional" : "Notional / leverage"}
              </span>
              <b>
                {activeIntent.notional_usd != null
                  ? `$${activeIntent.notional_usd}`
                  : "—"}
                {activeIntent.order_type === "trigger"
                  ? ""
                  : ` · ${activeIntent.leverage != null ? `${activeIntent.leverage}× preview` : "—"}`}
              </b>
            </div>
            <div>
              <span>Reduce only</span>
              <b>{activeIntent.reduce_only ? "YES" : "NO"}</b>
            </div>
            <div>
              <span>Wallet</span>
              <b>{shortAddress(activeIntent.wallet.address)}</b>
            </div>
            <div>
              <span>Cloid</span>
              <b>{activeIntent.cloid}</b>
            </div>
            <div>
              <span>Expires</span>
              <b>
                {formatUtc(activeIntent.expires_at)}
                {secondsLeft != null
                  ? ` · ${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, "0")} left`
                  : ""}
              </b>
            </div>
            <div>
              <span>Intent ID</span>
              <b>{activeIntent.id}</b>
            </div>
          </div>

          {activeIntent.order_type === "trigger" && activeIntent.action_preview.trigger ? (
            <p className="trade-field-hint">
              {activeIntent.trigger_kind === "tp" ? "Take-profit" : "Stop-loss"} triggers on
              Hyperliquid mark price. The worst-fill guard is{" "}
              {activeIntent.action_preview.trigger.guard_bps} bps beyond the trigger — the venue&apos;s
              market-on-trigger slippage bound — computed server-side.
            </p>
          ) : null}

          <div className="trade-risk-block">
            <span className="trade-subhead">
              Risk checks · {activeIntent.risk_checks.filter((check) => check.passed).length}/
              {activeIntent.risk_checks.length} PASSED
            </span>
            <ul className="trade-risk-list">
              {activeIntent.risk_checks.map((check) => (
                <li key={check.code} className={check.passed ? "is-pass" : "is-fail"}>
                  <b>
                    {check.passed ? "Pass" : "Fail"} · {check.label}
                  </b>
                  <small>{check.detail}</small>
                </li>
              ))}
            </ul>
          </div>

          {activeIntent.status === "rejected" ? (
            <>
              <div className="trade-error" role="alert">
                <b>Risk rejected · {activeIntent.rejection_code ?? "rejected"}</b>
                <span>{activeIntent.rejection_message ?? "This intent did not pass risk checks."}</span>
              </div>
              <button className="workspace-action" onClick={dismissActive}>
                Dismiss
              </button>
            </>
          ) : null}

          {activeIntent.status === "awaiting_signature" ? (
            <>
              {activeExpired ? (
                <div className="trade-error" role="alert">
                  <b>Intent expired locally</b>
                  <span>
                    The signing window elapsed. Refresh the status or preview a new order; this
                    intent cannot be signed.
                  </span>
                </div>
              ) : null}
              {!intentWalletLinked ? (
                <div className="trade-error" role="alert">
                  <b>Wallet link revoked</b>
                  <span>
                    The verified wallet link for this intent is no longer active. It cannot be
                    signed; preview a new order with an active wallet.
                  </span>
                </div>
              ) : null}
              <button
                className="trade-submit"
                onClick={() => void signAndSubmit()}
                disabled={signingActive || previewing || activeExpired || !intentWalletLinked}
              >
                {signButtonLabel}
              </button>
              <div className="trade-intent-actions">
                <button
                  className="workspace-action"
                  onClick={() => void refreshIntent(activeIntent.id)}
                  disabled={signingActive || activeAction != null}
                >
                  {activeAction === "refresh" ? "Refreshing…" : "Refresh status"}
                </button>
                <button
                  className="workspace-action is-danger"
                  onClick={() => void cancelIntent(activeIntent.id)}
                  disabled={signingActive || activeAction != null}
                >
                  {activeAction === "cancel" ? "Cancelling…" : "Cancel unsigned intent"}
                </button>
                {activeIntent.leverage != null && activeIntent.asset_index != null ? (
                  <button
                    className="workspace-action"
                    onClick={() => void applyLeverage()}
                    disabled={signingActive || activeAction != null}
                  >
                    {activeAction === "leverage"
                      ? "Applying leverage…"
                      : `Apply ${activeIntent.leverage}× leverage at venue`}
                  </button>
                ) : null}
              </div>
              <p className="trade-note">
                Signing happens in your browser wallet as EIP-712 typed data for a Hyperliquid{" "}
                {activeIntent.network} L1 order action. Klurien cannot sign, relay or move funds,
                and signatures are never stored.
              </p>
            </>
          ) : null}

          {activeIntent.status !== "awaiting_signature" && activeIntent.status !== "rejected" ? (
            <>
              {submitMessage ? (
                <div className="trade-info" role="status">
                  <b>Submission summary</b>
                  <span>{submitMessage}</span>
                </div>
              ) : null}
              <div
                className={`trade-intent-result ${
                  activeIntent.status === "submit_failed" || activeIntent.status === "venue_rejected"
                    ? "is-fail"
                    : activeIntent.status === "submission_unknown"
                      ? "is-warn"
                      : activeIntent.status.startsWith("confirmed")
                        ? "is-pass"
                        : ""
                }`}
              >
                <b>{statusHeadline(activeIntent)}</b>
                <span>{statusDescription(activeIntent)}</span>
                {activeIntent.rejection_message &&
                (activeIntent.status === "submit_failed" ||
                  activeIntent.status === "venue_rejected") ? (
                  <span>
                    {activeIntent.rejection_code ? `${activeIntent.rejection_code}: ` : ""}
                    {activeIntent.rejection_message}
                  </span>
                ) : null}
                {activeReconciliation ? <small>{activeReconciliation}</small> : null}
                {activeIntent.venue_oid != null ? <small>venue oid: {activeIntent.venue_oid}</small> : null}
              </div>
              {activeIntent.cancel?.status ? (
                <p className="trade-field-hint">
                  Venue cancel: {activeIntent.cancel.status}
                  {activeIntent.cancel.reported_at
                    ? ` · reported ${formatUtc(activeIntent.cancel.reported_at)}`
                    : ""}
                  {activeIntent.cancel.reconciled_at
                    ? ` · confirmed ${formatUtc(activeIntent.cancel.reconciled_at)}`
                    : ""}
                </p>
              ) : null}
              <div className="trade-intent-actions">
                {RECONCILABLE.has(activeIntent.status) ? (
                  <button
                    className="workspace-action"
                    onClick={() => void reconcileIntent(activeIntent.id)}
                    disabled={signingActive || activeAction != null}
                  >
                    {activeAction === "reconcile" ? "Reconciling…" : "Reconcile at venue"}
                  </button>
                ) : null}
                {activeIntent.venue_oid != null &&
                ["submitted", "confirmed_open", "submission_unknown"].includes(activeIntent.status) &&
                activeIntent.cancel?.status !== "confirmed_cancelled" ? (
                  <button
                    className="workspace-action is-danger"
                    onClick={() => void cancelAtVenue()}
                    disabled={signingActive || activeAction != null}
                  >
                    {activeAction === "venue-cancel"
                      ? "Cancelling at venue…"
                      : "Cancel at venue · wallet signs"}
                  </button>
                ) : null}
                <button className="workspace-action" onClick={dismissActive}>
                  Dismiss
                </button>
              </div>
              <p className="trade-note">
                Provenance: browser-reported venue responses are recorded as reported and reconciled
                separately against Hyperliquid public orderStatus by cloid; inability to reconcile is
                shown as unavailable, never as confirmation.
              </p>
            </>
          ) : null}
        </section>
      ) : null}

      {/* ------------------------------------------------ Reference panel */}
      <section className="trade-panel trade-reference-panel">
        <div className="trade-panel-head">
          <span>Venue reference</span>
          <em>{network}</em>
        </div>

        <div className="trade-price">
          <span>{network === "mainnet" ? "Mainnet" : "Testnet"} mid{currentMid?.asset ? ` · ${currentMid.asset}` : ""}</span>
          <b>
            {currentMid?.mid != null
              ? formatPrice(currentMid.mid, "price")
              : currentMid?.error
                ? "—"
                : "…"}
          </b>
          <small>
            {!currentMid
              ? `Reading ${network} mid…`
              : currentMid.error
                ? currentMid.error
                : `${currentMid.source ?? `Hyperliquid ${network}`} · ${currentMid.at ? formatUtc(new Date(currentMid.at).toISOString()) : "—"}`}
          </small>
        </div>

        <details className="trade-details" open>
          <summary>
            Order book · L2 · {bookState.book?.coin ?? currentMid?.asset ?? "…"}
          </summary>
          {bookState.key !== `${network}:${currentMid?.asset ?? ""}` ? (
            <small className="trade-field-hint">Reading book…</small>
          ) : bookState.error ? (
            <small className="trade-field-hint">{bookState.error}</small>
          ) : bookState.book ? (
            <div className="trade-book">
              {bookState.book.levels[1]
                .slice(0, 5)
                .reverse()
                .map((level) => (
                  <div className="trade-book-row is-ask" key={`a-${level.px}`}>
                    <span>{level.px}</span>
                    <b>{level.sz}</b>
                  </div>
                ))}
              <div className="trade-book-mid">
                {currentMid?.mid != null ? formatPrice(currentMid.mid, "price") : "—"}
              </div>
              {bookState.book.levels[0].slice(0, 5).map((level) => (
                <div className="trade-book-row is-bid" key={`b-${level.px}`}>
                  <span>{level.px}</span>
                  <b>{level.sz}</b>
                </div>
              ))}
            </div>
          ) : null}
        </details>

        <div className="trade-reference is-inline">
          <span>Reference · {fresh ? "fresh" : "stale"}</span>
          <b>{price != null ? formatPrice(price, "price") : "—"}</b>
          <small>
            {priceSource ?? "No source"} · {at ? formatUtc(new Date(at).toISOString()) : "No timestamp"}
          </small>
        </div>

        <details className="trade-details">
          <summary>About this ticket</summary>
          <p className="trade-note">
            {isMainnet
              ? "Mainnet uses real funds in your own Hyperliquid account. The price you enter is the worst acceptable fill; your wallet signs every order and Klurien cannot move funds."
              : "Testnet books can diverge from market reference prices; your limit price is what the order action carries. Testnet uses mock funds and requires an existing funded Hyperliquid testnet account."}{" "}
            {!isMainnet ? (
              <>
                <a href={faucetUrl} target="_blank" rel="noreferrer noopener">
                  Official faucet
                </a>{" "}
                requires a mainnet deposit with the same address.
              </>
            ) : null}
          </p>
        </details>
      </section>
        </>
      ) : null}


      {/* ------------------------------------------------- Intent history */}
      {effectiveRailTab === "orders" && signedIn ? (
        <section className="trade-panel" aria-label="Recent order intents">
          <div className="trade-panel-head">
            <span>Recent intents</span>
            <em>Up to 10</em>
          </div>
          {ticketError && !activeIntent ? (
            <div className="trade-error" role="alert">
              <b>Order ticket</b>
              <span>{ticketError}</span>
            </div>
          ) : null}
          {!intentsLoaded ? (
            <p className="trade-note">Reading intent history…</p>
          ) : intentsError && intents.length === 0 ? (
            <div className="trade-error" role="alert">
              <b>Intent history unavailable</b>
              <span>{intentsError}</span>
              <button
                className="workspace-action"
                onClick={() => {
                  setIntentsLoaded(false);
                  setIntentsRetry((value) => value + 1);
                }}
              >
                Retry
              </button>
            </div>
          ) : intents.length === 0 ? (
            <p className="trade-note">
              No order intents yet. Previewing an order stores an immutable, risk-checked
              intent you can sign only in your own wallet.
            </p>
          ) : (
            <div className="trade-history">
              {intents.map((intent) => {
                const busyForIntent = intentAction?.id === intent.id;
                const isActive = activeIntent?.id === intent.id;
                return (
                  <article
                    className={`trade-history-item ${isActive ? "is-selected" : ""}`}
                    key={intent.id}
                  >
                    <div className="trade-history-head">
                      <b>
                        {intent.order_type === "trigger"
                          ? `${intent.symbol} · ${intent.side === "buy" ? "Buy" : "Sell"} · ${intent.size ?? "—"} · ${intent.trigger_kind === "tp" ? "TP" : "SL"} @ ${intent.trigger_px} (guard ${intent.limit_price})`
                          : `${intent.symbol} · ${intent.side === "buy" ? "Buy" : "Sell"} · ${intent.size ?? "—"} @ ${intent.limit_price}`}
                      </b>
                      <span className={`trade-status-chip ${statusTone(intent.status)}`}>
                        {STATUS_LABEL[intent.status]}
                      </span>
                    </div>
                    <small>
                      {formatUtc(intent.created_at)} · {intent.network} · {shortAddress(intent.wallet.address)}
                      {intent.reconciliation ? ` · ${intent.reconciliation.status}` : ""}
                    </small>
                    <div className="trade-history-actions">
                      <button
                        className="workspace-action"
                        onClick={() => resumeIntent(intent)}
                        disabled={signingActive || busyForIntent}
                      >
                        {intent.status === "awaiting_signature" ? "View & sign" : "View"}
                      </button>
                      {intent.status === "awaiting_signature" ? (
                        <button
                          className="workspace-action is-danger"
                          onClick={() => void cancelIntent(intent.id)}
                          disabled={signingActive || busyForIntent}
                        >
                          {busyForIntent && intentAction?.action === "cancel" ? "Cancelling…" : "Cancel"}
                        </button>
                      ) : null}
                      {RECONCILABLE.has(intent.status) ? (
                        <button
                          className="workspace-action"
                          onClick={() => void reconcileIntent(intent.id)}
                          disabled={signingActive || busyForIntent}
                        >
                          {busyForIntent && intentAction?.action === "reconcile"
                            ? "Reconciling…"
                            : "Reconcile"}
                        </button>
                      ) : null}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      ) : null}

      {/* ------------------------------------------- Venue account (owner) */}
      {effectiveRailTab === "account" && signedIn && !activeWallet ? (
        <section className="trade-panel">
          <div className="trade-panel-head">
            <span>No verified wallet</span>
            <em>Account</em>
          </div>
          <p className="trade-note">
            Link and verify a wallet to read Hyperliquid balances, positions, open orders and
            fills. Klurien only reads public account data; it cannot move funds.
          </p>
          <button className="workspace-action" onClick={onOpenWallet}>
            Open wallet
          </button>
        </section>
      ) : null}
      {effectiveRailTab === "account" && signedIn && activeWallet ? (
        <section className="trade-panel" aria-label="Venue account">
          <div className="trade-panel-head">
            <span>Venue account · {network === "mainnet" ? "Mainnet" : "Testnet"}</span>
            <em>{shortAddress(activeWallet.address)}</em>
          </div>
          {accountError ? (
            <div className="trade-error" role="alert">
              <b>Account read failed</b>
              <span>{accountError}</span>
              <button
                className="workspace-action"
                onClick={() => {
                  setAccountError(null);
                  setAccountRetry((value) => value + 1);
                }}
              >
                Retry
              </button>
            </div>
          ) : null}
          {!accountSnapshot && !accountError ? (
            <p className="trade-note">Reading venue account, positions, orders and fills…</p>
          ) : null}
          {accountSnapshot ? (
            <>
              <div className="trade-estimate">
                <div>
                  <span>Account value</span>
                  <b>
                    {accountSnapshot.perps.state.marginSummary?.accountValue != null
                      ? `$${formatCompact(Number(accountSnapshot.perps.state.marginSummary.accountValue))}`
                      : "—"}
                  </b>
                </div>
                <div>
                  <span>Withdrawable</span>
                  <b>
                    {accountSnapshot.perps.state.withdrawable != null
                      ? `$${formatCompact(Number(accountSnapshot.perps.state.withdrawable))}`
                      : "—"}
                  </b>
                </div>
                <div>
                  <span>Margin used</span>
                  <b>
                    {accountSnapshot.perps.state.crossMarginSummary?.totalMarginUsed != null
                      ? `$${formatCompact(Number(accountSnapshot.perps.state.crossMarginSummary.totalMarginUsed))}`
                      : "—"}
                  </b>
                </div>
                <div>
                  <span>Open orders / fills</span>
                  <b>
                    {accountSnapshot.open_orders.orders.length} / {accountSnapshot.fills.fills.length}
                  </b>
                </div>
              </div>

              {fillSummary.count > 0 || fillSummary.fundingCount > 0 ? (
                <div
                  className="trade-pnl-strip"
                  aria-label="Realized profit and loss from recent venue activity"
                >
                  {fillSummary.count > 0 ? (
                    <>
                      <div>
                        <span>Trading PnL · last {fillSummary.count} fills</span>
                        <b className={fillSummary.net >= 0 ? "value-up" : "value-down"}>
                          {signedUsd(fillSummary.net)}
                        </b>
                      </div>
                      <small>
                        gross {signedUsd(fillSummary.realized)} · fees $
                        {formatCompact(fillSummary.fees)} · excludes funding
                      </small>
                    </>
                  ) : (
                    <small>No fills on this account yet.</small>
                  )}
                  {fillSummary.fundingCount > 0 ? (
                    <>
                      <div className="trade-pnl-funding-row">
                        <span>Funding · last {fillSummary.fundingCount} payments</span>
                        <b className={fillSummary.funding >= 0 ? "value-up" : "value-down"}>
                          {signedUsd(fillSummary.funding)}
                        </b>
                      </div>
                      <small>
                        {fillSummary.count > 0
                          ? `Trading + funding ${signedUsd(fillSummary.net + fillSummary.funding)}`
                          : "Funding payments reported by the venue"}
                      </small>
                    </>
                  ) : fillSummary.fundingUnavailable ? (
                    <small>Funding history was not available from the venue.</small>
                  ) : null}
                </div>
              ) : fillSummary.fundingUnavailable ? (
                <div className="trade-pnl-strip">
                  <small>Funding history was not available from the venue.</small>
                </div>
              ) : null}

              <span className="trade-subhead">Positions</span>
              {accountSnapshot.perps.state.assetPositions?.length ? (
                <div className="trade-history">
                  {accountSnapshot.perps.state.assetPositions.map(({ position }) => {
                    const szi = Number(position.szi);
                    const entryPx = position.entryPx != null ? Number(position.entryPx) : null;
                    const liqPx =
                      position.liquidationPx != null ? Number(position.liquidationPx) : null;
                    const roe = Number(position.returnOnEquity) * 100;
                    const upnl = Number(position.unrealizedPnl);
                    return (
                      <article className="trade-history-item" key={position.coin}>
                        <div className="trade-history-head">
                          <b>
                            {position.coin} · {szi < 0 ? "Short" : "Long"}{" "}
                            {Number.isFinite(szi) ? Math.abs(szi) : position.szi} @{" "}
                            {entryPx != null && Number.isFinite(entryPx)
                              ? formatPrice(entryPx, "price")
                              : "—"}
                          </b>
                          <span
                            className={
                              upnl >= 0 ? "trade-status-chip is-ok" : "trade-status-chip is-rejected"
                            }
                          >
                            uPnL {signedUsd(upnl)}
                          </span>
                        </div>
                        <small>
                          value ${formatCompact(Number(position.positionValue))} · margin{" "}
                          {position.marginUsed != null
                            ? `$${formatCompact(Number(position.marginUsed))}`
                            : "—"}{" "}
                          · {position.leverage?.value ?? "—"}× {position.leverage?.type ?? ""}
                          {Number.isFinite(roe)
                            ? ` · ROE ${formatPct(roe)}`
                            : ""}{" "}
                          · liq{" "}
                          {liqPx != null && Number.isFinite(liqPx)
                            ? formatPrice(liqPx, "price")
                            : "—"}
                        </small>
                        <div className="trade-history-actions">
                          <button
                            className="workspace-action"
                            onClick={() => protectPosition(position.coin)}
                            disabled={controlsDisabled}
                            title="Prepare a reduce-only stop-loss or take-profit trigger for this position"
                          >
                            Protect · Stop / TP
                          </button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              ) : (
                <p className="trade-note">No open positions.</p>
              )}

              <span className="trade-subhead">Spot balances</span>
              {accountSnapshot.spot.state.balances?.length ? (
                <div className="trade-history">
                  {accountSnapshot.spot.state.balances.map((balance) => (
                    <article className="trade-history-item" key={balance.coin}>
                      <div className="trade-history-head">
                        <b>{balance.coin}</b>
                        <span className="trade-status-chip">total {balance.total}</span>
                      </div>
                      <small>hold {balance.hold}</small>
                    </article>
                  ))}
                </div>
              ) : (
                <p className="trade-note">No spot balances.</p>
              )}

              <span className="trade-subhead">Open orders</span>
              {accountSnapshot.open_orders.orders.length ? (
                <div className="trade-history">
                  {accountSnapshot.open_orders.orders.slice(0, 10).map((order) => (
                    <article className="trade-history-item" key={order.oid}>
                      <div className="trade-history-head">
                        <b>
                          {order.coin} · {order.side === "B" ? "Buy" : "Sell"} · {order.sz} @{" "}
                          {order.limitPx}
                        </b>
                        <span className="trade-status-chip">oid {order.oid}</span>
                      </div>
                      <div className="trade-history-actions">
                        <button
                          className="workspace-action is-danger"
                          onClick={() => void cancelOpenOrder(order)}
                          disabled={openOrderCancel != null || order.asset_index == null}
                        >
                          {openOrderCancel === String(order.oid) ? "Cancelling…" : "Cancel · wallet signs"}
                        </button>
                      </div>
                    </article>
                  ))}
                </div>
              ) : (
                <p className="trade-note">No open orders.</p>
              )}

              <span className="trade-subhead">Recent fills</span>
              {accountSnapshot.fills.fills.length ? (
                <div className="trade-history">
                  {accountSnapshot.fills.fills.slice(-5).reverse().map((fill) => (
                    <article className="trade-history-item" key={`${fill.oid}-${fill.time}`}>
                      <div className="trade-history-head">
                        <b>
                          {fill.coin} · {fill.dir ?? fill.side} · {fill.sz} @ {fill.px}
                        </b>
                        <span className={Number(fill.closedPnl) >= 0 ? "trade-status-chip is-ok" : "trade-status-chip is-rejected"}>
                          closed {signedUsd(Number(fill.closedPnl))}
                        </span>
                      </div>
                      <small>
                        fee {fill.fee} · {formatUtc(new Date(fill.time).toISOString())}
                      </small>
                    </article>
                  ))}
                </div>
              ) : (
                <p className="trade-note">No fills on this account yet.</p>
              )}
              <p className="trade-field-hint">
                Source: Hyperliquid {network} public info endpoint · read-only. Positions and PnL
                are the venue&apos;s values, not Klurien estimates.
              </p>
            </>
          ) : null}
        </section>
      ) : null}

      {/* -------------------------------------------------------- Mainnet */}
      {effectiveRailTab === "safety" ? (
        <>
      <section className="trade-panel">
        <div className="trade-panel-head">
          <span>Mainnet execution authorization</span>
          <em>{mainnetAuthorized ? "Authorized · owner operated" : "Not authorized"}</em>
        </div>
        <p className="trade-note">
          {mainnetAuthorized
            ? "An explicit owner authorization is active for this account. Mainnet orders still require your wallet signature for every action. The review gates below remain external processes; authorization is a recorded owner decision, not a claim that they are complete."
            : (mainnetNet?.reason ??
              "Real-money mainnet execution requires an explicit owner authorization recorded for your account. No configuration setting can grant it.")}
        </p>
        {mainnetAuth?.authorization ? (
          <p className="trade-field-hint">
            Authorized {formatUtc(mainnetAuth.authorization.authorized_at)} · scope{" "}
            {mainnetAuth.authorization.scope} · acknowledged gates:{" "}
            {mainnetAuth.authorization.acknowledged_gates.length > 0
              ? mainnetAuth.authorization.acknowledged_gates.join(", ")
              : "none"}
            {mainnetAuth.authorization.note ? ` · ${mainnetAuth.authorization.note}` : ""}
          </p>
        ) : null}
        {mainnetGates.length > 0 ? (
          <details className="trade-gates">
            <summary>
              {pendingGates}/{mainnetGates.length} review gates pending
            </summary>
            <ul>
              {mainnetGates.map((gate) => (
                <li key={gate.id}>
                  <b>{gate.label}</b> · {gate.status}
                  <small>{gate.detail}</small>
                </li>
              ))}
            </ul>
          </details>
        ) : null}
        <p className="trade-note">
          Signing uses {venueTestnet?.sdk ?? "@nktkas/hyperliquid"} with direct wallet L1 actions.
          {isMainnet
            ? " Mainnet orders move real funds; Klurien never holds them."
            : " Testnet orders use mock funds and are not real-money trades."}
        </p>
      </section>

      {/* -------------------------------------------------------- Account */}
      <section className="trade-panel">
        <div className="trade-panel-head">
          <span>Account &amp; custody</span>
          <em>Non-custodial</em>
        </div>
        <p className="trade-note">
          Klurien servers store only public addresses, immutable order intents and reported results.
          They never hold funds, private keys or signatures, and cannot sign or relay orders. An
          optional Klurien Wallet keeps its encrypted keys in your browser only.
        </p>
        <button className="workspace-action" onClick={onOpenWallet}>
          Open wallet &amp; account
        </button>
      </section>
        </>
      ) : null}
      </div>

      {onResizeStart ? (
        <div
          className="layout-resizer is-start"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize order ticket"
          tabIndex={0}
          title="Drag or use arrow keys to resize"
          onPointerDown={onResizeStart}
          onKeyDown={onResizeKeyDown}
        />
      ) : null}
    </aside>
  );
}
