"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";

import { ApiError, api } from "@/lib/api";
import { formatCompact, formatPrice, formatUtc } from "@/lib/format";
import { useNow } from "@/lib/hooks";
import type {
  CreateOrderIntentRequest,
  ExecutionCapabilities,
  OrderIntent,
  OrderIntentStatus,
  TimeInForce,
  WalletLink,
} from "@/lib/types";
import {
  getBrowserWallet,
  getConnectedWallet,
  sameAddress,
  shortAddress,
  submitHyperliquidTestnetOrder,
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
}

type SizeMode = "notional" | "size";
type Side = "buy" | "sell";
type SigningStage = "preflight" | "signing" | "recording" | null;
type IntentActionKind = "cancel" | "reconcile" | "refresh";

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

const DEFAULT_FAUCET_URL = "https://app.hyperliquid-testnet.xyz/drip";
const DECIMAL_RE = /^(?:\d+(?:\.\d+)?|\.\d+)$/;

const STATUS_LABEL: Record<OrderIntentStatus, string> = {
  awaiting_signature: "AWAITING SIGNATURE",
  rejected: "RISK REJECTED",
  cancelled: "CANCELLED",
  expired: "EXPIRED",
  submitted: "SUBMITTED · REPORTED",
  submission_unknown: "SUBMISSION UNKNOWN",
  confirmed_open: "CONFIRMED OPEN",
  confirmed_filled: "CONFIRMED FILLED",
  confirmed_closed: "CONFIRMED CLOSED",
  venue_rejected: "VENUE REJECTED",
  submit_failed: "SUBMIT FAILED",
};

const RECONCILABLE: ReadonlySet<OrderIntentStatus> = new Set<OrderIntentStatus>([
  "submitted",
  "submission_unknown",
  "confirmed_open",
  "confirmed_filled",
  "confirmed_closed",
  "venue_rejected",
]);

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
      return "BROWSER-REPORTED ACCEPTANCE · NOT SERVER-VERIFIED";
    case "submission_unknown":
      return "SUBMISSION OUTCOME UNKNOWN";
    case "confirmed_open":
      return "VENUE-CONFIRMED OPEN ORDER";
    case "confirmed_filled":
      return "VENUE-CONFIRMED FILLED ORDER";
    case "confirmed_closed":
      return "VENUE-CONFIRMED CLOSED ORDER";
    case "venue_rejected":
      return "VENUE REJECTED ORDER";
    case "submit_failed":
      return "SUBMISSION FAILED";
    case "expired":
      return "INTENT EXPIRED UNSIGNED";
    case "cancelled":
      return "INTENT CANCELLED UNSIGNED";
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
        "may not exist at Hyperliquid testnet. Reconcile by cloid before retrying."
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
}: TradeRailProps) {
  const now = useNow(1000);
  const [side, setSide] = useState<Side>("buy");
  const [sizeMode, setSizeMode] = useState<SizeMode>("notional");
  const [notionalInput, setNotionalInput] = useState("1000");
  const [sizeInput, setSizeInput] = useState("0.1");
  const [tif, setTif] = useState<TimeInForce>("Gtc");
  const [leverageInput, setLeverageInput] = useState("2");
  const [reduceOnly, setReduceOnly] = useState(false);
  const [limitDraft, setLimitDraft] = useState<string | null>(null);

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

  /* ---- Hyperliquid testnet mids for an honest testnet reference ---- */
  useEffect(() => {
    let active = true;
    let inFlight = false;
    let controller = new AbortController();

    const load = async () => {
      if (inFlight || document.visibilityState !== "visible") return;
      inFlight = true;
      controller = new AbortController();
      try {
        // Public testnet reference read through the API so the browser never
        // depends on Hyperliquid's cross-origin preflight behavior.
        const response = await api.testnetMid(symbol, controller.signal);
        if (!active) return;
        const quote = response.data;
        const mid = Number(quote.mid);
        const at = Date.parse(quote.retrieved_at);
        if (!Number.isFinite(mid) || mid <= 0 || !Number.isFinite(at)) {
          throw new Error("Hyperliquid testnet returned an unreadable mid reference.");
        }
        setMidState({
          key: symbol,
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
          key: symbol,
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
  }, [symbol]);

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

  const currentMid = midState.key === symbol ? midState : null;
  const trackedLimit = currentMid?.mid != null ? formatInputDecimal(currentMid.mid) : "";
  const limitValue = limitDraft ?? trackedLimit;
  const testnetNet = capabilities?.networks.find((item) => item.id === "testnet") ?? null;
  const mainnetNet = capabilities?.networks.find((item) => item.id === "mainnet") ?? null;
  const testnetDisabled = capabilities != null && testnetNet?.enabled === false;
  const venueTestnet =
    capabilities?.venues.find((item) => item.id === "hyperliquid")?.networks.testnet ?? null;
  const mainnetGates = mainnetNet?.gates ?? [];
  const pendingGates = mainnetGates.filter((gate) => gate.status !== "complete").length;
  const faucetUrl = venueTestnet?.faucet_url || DEFAULT_FAUCET_URL;
  const activeWallet = wallets.find((item) => item.id === selectedWalletId) ?? wallets[0] ?? null;
  const fresh = at != null && (now === 0 || now - at < 30_000);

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
      setTicketError("Sign in to preview a testnet order intent.");
      return;
    }
    if (!activeWallet) {
      setTicketError("Link and verify a wallet before previewing an order.");
      return;
    }
    if (testnetDisabled) {
      setTicketError("Testnet execution is disabled in this deployment.");
      return;
    }
    const limitRaw = positiveDecimal(limitValue);
    if (!limitRaw) {
      setTicketError("Enter a positive decimal limit price.");
      return;
    }
    const amountRaw = sizeMode === "size" ? positiveDecimal(sizeInput) : positiveDecimal(notionalInput);
    if (!amountRaw) {
      setTicketError(
        sizeMode === "size" ? "Enter a positive base-asset size." : "Enter a positive USD notional.",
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
    const payload: CreateOrderIntentRequest = {
      venue: "hyperliquid",
      network: "testnet",
      wallet_link_id: activeWallet.id,
      symbol,
      side,
      order_type: "limit",
      time_in_force: tif,
      limit_price: limitRaw,
      reduce_only: reduceOnly,
      ...(sizeMode === "size" ? { size: amountRaw } : { notional_usd: amountRaw }),
      ...(leverage != null ? { leverage } : {}),
    };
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
    const params: HyperliquidOrderParams = {
      orders: [
        {
          a: request.a,
          b: request.b,
          p: request.p,
          s: request.s,
          r: request.r,
          t: { limit: { tif: request.t.limit.tif } },
          c: request.c as `0x${string}`,
        },
      ],
      grouping: "na",
    };

    let phase: "preflight" | "signing" | "recording" = "preflight";
    try {
      const provider = getBrowserWallet();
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
      const result = await submitHyperliquidTestnetOrder(provider, connected.address, params);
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
            `(${errorMessage(recordError)}${code ? ` · ${code}` : ""}). Check your Hyperliquid testnet ` +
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
            `Check your Hyperliquid testnet account and reconcile this intent before retrying (${errorMessage(error)}).`,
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

  const previewing = busy === "preview";
  const controlsDisabled = previewing || signingActive;
  const signButtonLabel =
    signingStage === "preflight"
      ? "CHECKING WALLET LINK…"
      : signingStage === "signing"
        ? "CONFIRM SIGNATURE IN WALLET…"
        : signingStage === "recording"
          ? "RECORDING & RECONCILING…"
          : "SIGN & SUBMIT TESTNET ORDER";
  const activeReconciliation = activeIntent ? reconciliationLine(activeIntent) : null;
  const activeAction = activeIntent && intentAction?.id === activeIntent.id ? intentAction.action : null;

  return (
    <aside className="trade-rail" aria-label="Testnet order ticket and account">
      {/* ------------------------------------------------ Reference panel */}
      <section className="trade-panel">
        <div className="trade-panel-head">
          <span>HYPERLIQUID TESTNET TICKET</span>
          <em>{symbol}</em>
        </div>

        <div className="trade-network">
          <span className="trade-network-active">TESTNET · MOCK FUNDS</span>
          <span
            className="trade-network-locked"
            title={mainnetNet?.reason ?? "Mainnet real-money execution is locked."}
          >
            MAINNET · LOCKED
          </span>
        </div>

        <div className="trade-price">
          <span>TESTNET MID{currentMid?.asset ? ` · ${currentMid.asset}` : ""}</span>
          <b>
            {currentMid?.mid != null
              ? formatPrice(currentMid.mid, "price")
              : currentMid?.error
                ? "—"
                : "…"}
          </b>
          <small>
            {!currentMid
              ? "READING TESTNET MID…"
              : currentMid.error
                ? currentMid.error
                : `${currentMid.source ?? "Hyperliquid testnet"} · ${currentMid.at ? formatUtc(new Date(currentMid.at).toISOString()) : "—"}`}
          </small>
        </div>

        <div className="trade-reference">
          <span>MARKET REFERENCE · {fresh ? "FRESH" : "STALE"}</span>
          <b>{price != null ? formatPrice(price, "price") : "—"}</b>
          <small>
            {priceSource ?? "NO SOURCE"} · {at ? formatUtc(new Date(at).toISOString()) : "NO TIMESTAMP"} ·
            not used for testnet execution
          </small>
        </div>

        <p className="trade-note">
          Testnet books can diverge from market reference prices; your limit price is what the
          order action carries. Testnet uses mock funds and requires an existing funded Hyperliquid
          testnet account.{" "}
          <a href={faucetUrl} target="_blank" rel="noreferrer noopener">
            Official faucet
          </a>{" "}
          requires a mainnet deposit with the same address.
        </p>
      </section>

      {/* -------------------------------------------------- Session gates */}
      {!signedIn ? (
        <section className="trade-panel">
          <div className="trade-panel-head">
            <span>SIGN-IN REQUIRED</span>
            <em>SESSION</em>
          </div>
          <p className="trade-note">
            Sign in to link and verify a wallet, preview risk-checked testnet limit orders and sign
            in your browser wallet. Klurien never asks for seed phrases or private keys.
          </p>
          <button className="state-action trade-signin" onClick={onRequestSignIn}>
            SIGN IN
          </button>
        </section>
      ) : capabilitiesError && !capabilities ? (
        <section className="trade-panel">
          <div className="trade-panel-head">
            <span>EXECUTION CAPABILITIES UNAVAILABLE</span>
            <em>ERROR</em>
          </div>
          <div className="trade-error" role="alert">
            <b>CANNOT CONFIRM EXECUTION GATES</b>
            <span>{capabilitiesError}</span>
          </div>
          <button
            className="workspace-action"
            onClick={() => {
              setCapabilitiesError(null);
              setCapabilitiesRetry((value) => value + 1);
            }}
          >
            RETRY
          </button>
        </section>
      ) : !capabilities ? (
        <section className="trade-panel">
          <div className="trade-panel-head">
            <span>READING EXECUTION GATES</span>
            <em>PREFLIGHT</em>
          </div>
          <p className="trade-note">Loading declared execution capabilities and limits…</p>
        </section>
      ) : testnetDisabled ? (
        <section className="trade-panel">
          <div className="trade-panel-head">
            <span>TESTNET EXECUTION DISABLED</span>
            <em>DEPLOYMENT</em>
          </div>
          <p className="trade-note">
            Testnet execution is disabled by this deployment&apos;s configuration. No order intent
            can be created.
          </p>
        </section>
      ) : !walletsLoaded ? (
        <section className="trade-panel">
          <div className="trade-panel-head">
            <span>READING VERIFIED WALLETS</span>
            <em>SESSION</em>
          </div>
          <p className="trade-note">Loading verified wallet links…</p>
        </section>
      ) : walletsError && wallets.length === 0 ? (
        <section className="trade-panel">
          <div className="trade-panel-head">
            <span>WALLET LINKS UNAVAILABLE</span>
            <em>ERROR</em>
          </div>
          <div className="trade-error" role="alert">
            <b>COULD NOT LOAD WALLETS</b>
            <span>{walletsError}</span>
          </div>
          <button
            className="workspace-action"
            onClick={() => {
              setWalletsLoaded(false);
              void refreshWallets();
            }}
          >
            RETRY
          </button>
        </section>
      ) : wallets.length === 0 ? (
        <section className="trade-panel">
          <div className="trade-panel-head">
            <span>VERIFIED WALLET REQUIRED</span>
            <em>NON-CUSTODIAL</em>
          </div>
          <p className="trade-note">
            Link and verify a wallet address first. Linking proves you control the public address
            with a free single-use signature; it does not authorize trading or give Klurien access
            to keys or funds.
          </p>
          <button className="workspace-action" onClick={onOpenWallet}>
            OPEN WALLET
          </button>
        </section>
      ) : (
        <section className="trade-panel">
          <div className="trade-panel-head">
            <span>TESTNET LIMIT ORDER</span>
            <em>{side === "buy" ? "BUY / LONG" : "SELL / SHORT"}</em>
          </div>

          <label className="trade-field">
            <span>SIGNING WALLET · VERIFIED LINK</span>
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

          <div className="trade-field-block">
            <div className="trade-field-row">
              <label className="trade-field trade-grow">
                <span>LIMIT PRICE · TESTNET USD</span>
                <input
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  spellCheck={false}
                  value={limitValue}
                  placeholder={currentMid?.mid != null ? trackedLimit : "Enter limit price"}
                  onChange={(event) => setLimitDraft(event.target.value)}
                  onFocus={() => {
                    if (limitDraft === null && trackedLimit) setLimitDraft(trackedLimit);
                  }}
                  disabled={controlsDisabled}
                />
              </label>
              <button
                type="button"
                className="workspace-action trade-inline-action"
                onClick={() => setLimitDraft(null)}
                disabled={controlsDisabled || currentMid?.mid == null}
              >
                USE MID
              </button>
            </div>
            <small className="trade-field-hint">
              {limitDraft === null
                ? currentMid?.mid != null
                  ? "Tracking the testnet mid, rounded to 5 significant figures. Click the field to pin a limit price."
                  : "Testnet mid unavailable — enter a limit price manually."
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
              BUY / LONG
            </button>
            <button
              type="button"
              className={side === "sell" ? "is-active is-short" : ""}
              onClick={() => setSide("sell")}
              aria-pressed={side === "sell"}
              disabled={controlsDisabled}
            >
              SELL / SHORT
            </button>
          </div>

          <div className="trade-field-block">
            <div className="trade-field-row">
              <label className="trade-field trade-grow">
                <span>{sizeMode === "size" ? "ORDER SIZE · BASE ASSET" : "ORDER NOTIONAL · USD"}</span>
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
              <span>~ SIZE</span>
              <b>{estSize != null ? formatPrice(estSize, "price") : "—"}</b>
            </div>
            <div>
              <span>~ NOTIONAL</span>
              <b>{estNotional != null ? `$${formatCompact(estNotional)}` : "—"}</b>
            </div>
            <div>
              <span>MARGIN PREVIEW</span>
              <b>{estMargin != null ? `$${formatCompact(estMargin)}` : "—"}</b>
            </div>
            <div>
              <span>FEE / LIQUIDATION</span>
              <b>VENUE DEPENDENT</b>
            </div>
          </div>

          <div className="trade-field-grid">
            <label className="trade-field">
              <span>TIME IN FORCE</span>
              <select
                value={tif}
                onChange={(event) => setTif(event.target.value as TimeInForce)}
                disabled={controlsDisabled}
              >
                <option value="Gtc">GTC · RESTING</option>
                <option value="Ioc">IOC · IMMEDIATE</option>
                <option value="Alo">ALO · POST ONLY</option>
              </select>
            </label>
            <label className="trade-field">
              <span>LEVERAGE PREVIEW · ×</span>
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
            Leverage is a margin-preview input only; the order action does not change venue account
            leverage. Fees and liquidation prices follow Hyperliquid margin tiers and are not
            estimated by Klurien.
          </p>

          <label className="trade-check">
            <input
              type="checkbox"
              checked={reduceOnly}
              onChange={(event) => setReduceOnly(event.target.checked)}
              disabled={controlsDisabled}
            />
            <span>REDUCE ONLY</span>
          </label>

          <div className="trade-constraints">
            <span>
              MIN ${capabilities.risk_limits.min_notional_usd} · CAP $
              {formatCompact(capabilities.risk_limits.testnet_max_notional_usd)} · TTL{" "}
              {capabilities.risk_limits.intent_ttl_s}s
            </span>
          </div>

          <button
            type="submit"
            className="trade-submit"
            onClick={(event) => void previewOrder(event)}
            disabled={controlsDisabled}
          >
            {previewing ? "RUNNING RISK CHECKS…" : "PREVIEW & RISK CHECK"}
          </button>

          {ticketError ? (
            <div className="trade-error" role="alert">
              <b>ORDER TICKET</b>
              <span>{ticketError}</span>
            </div>
          ) : null}
          {ticketInfo ? (
            <div className="trade-info" role="status">
              <b>NEXT STEP</b>
              <span>{ticketInfo}</span>
            </div>
          ) : null}
        </section>
      )}

      {/* ------------------------------------------- Active intent panel */}
      {signedIn && activeIntent ? (
        <section className="trade-panel trade-intent-panel" aria-label="Immutable order intent preview">
          <div className="trade-panel-head">
            <span>IMMUTABLE INTENT PREVIEW</span>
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
              <span>VENUE / NETWORK</span>
              <b>
                {activeIntent.venue} · {activeIntent.network}
              </b>
            </div>
            <div>
              <span>MARKET</span>
              <b>
                {activeIntent.symbol}
                {activeIntent.venue_asset ? ` → ${activeIntent.venue_asset}` : ""}
              </b>
            </div>
            <div>
              <span>SIDE / TYPE / TIF</span>
              <b>
                {activeIntent.side === "buy" ? "BUY / LONG" : "SELL / SHORT"} ·{" "}
                {activeIntent.order_type.toUpperCase()} · {activeIntent.time_in_force}
              </b>
            </div>
            <div>
              <span>SIZE / LIMIT</span>
              <b>
                {activeIntent.size ?? "—"} @ {activeIntent.limit_price}
              </b>
            </div>
            <div>
              <span>NOTIONAL / LEVERAGE</span>
              <b>
                {activeIntent.notional_usd != null ? `$${activeIntent.notional_usd}` : "—"} ·{" "}
                {activeIntent.leverage != null ? `${activeIntent.leverage}× preview` : "—"}
              </b>
            </div>
            <div>
              <span>REDUCE ONLY</span>
              <b>{activeIntent.reduce_only ? "YES" : "NO"}</b>
            </div>
            <div>
              <span>WALLET</span>
              <b>{shortAddress(activeIntent.wallet.address)}</b>
            </div>
            <div>
              <span>CLOID</span>
              <b>{activeIntent.cloid}</b>
            </div>
            <div>
              <span>EXPIRES</span>
              <b>
                {formatUtc(activeIntent.expires_at)}
                {secondsLeft != null
                  ? ` · ${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, "0")} left`
                  : ""}
              </b>
            </div>
            <div>
              <span>INTENT ID</span>
              <b>{activeIntent.id}</b>
            </div>
          </div>

          <div className="trade-risk-block">
            <span className="trade-subhead">
              RISK CHECKS · {activeIntent.risk_checks.filter((check) => check.passed).length}/
              {activeIntent.risk_checks.length} PASSED
            </span>
            <ul className="trade-risk-list">
              {activeIntent.risk_checks.map((check) => (
                <li key={check.code} className={check.passed ? "is-pass" : "is-fail"}>
                  <b>
                    {check.passed ? "PASS" : "FAIL"} · {check.label}
                  </b>
                  <small>{check.detail}</small>
                </li>
              ))}
            </ul>
          </div>

          {activeIntent.status === "rejected" ? (
            <>
              <div className="trade-error" role="alert">
                <b>RISK REJECTED · {activeIntent.rejection_code ?? "rejected"}</b>
                <span>{activeIntent.rejection_message ?? "This intent did not pass risk checks."}</span>
              </div>
              <button className="workspace-action" onClick={dismissActive}>
                DISMISS
              </button>
            </>
          ) : null}

          {activeIntent.status === "awaiting_signature" ? (
            <>
              {activeExpired ? (
                <div className="trade-error" role="alert">
                  <b>INTENT EXPIRED LOCALLY</b>
                  <span>
                    The signing window elapsed. Refresh the status or preview a new order; this
                    intent cannot be signed.
                  </span>
                </div>
              ) : null}
              {!intentWalletLinked ? (
                <div className="trade-error" role="alert">
                  <b>WALLET LINK REVOKED</b>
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
                  {activeAction === "refresh" ? "REFRESHING…" : "REFRESH STATUS"}
                </button>
                <button
                  className="workspace-action is-danger"
                  onClick={() => void cancelIntent(activeIntent.id)}
                  disabled={signingActive || activeAction != null}
                >
                  {activeAction === "cancel" ? "CANCELLING…" : "CANCEL UNSIGNED INTENT"}
                </button>
              </div>
              <p className="trade-note">
                Signing happens in your browser wallet as EIP-712 typed data for a Hyperliquid
                testnet L1 order action. Klurien cannot sign, relay or cancel orders at the venue,
                and signatures are never stored.
              </p>
            </>
          ) : null}

          {activeIntent.status !== "awaiting_signature" && activeIntent.status !== "rejected" ? (
            <>
              {submitMessage ? (
                <div className="trade-info" role="status">
                  <b>SUBMISSION SUMMARY</b>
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
              <div className="trade-intent-actions">
                {RECONCILABLE.has(activeIntent.status) ? (
                  <button
                    className="workspace-action"
                    onClick={() => void reconcileIntent(activeIntent.id)}
                    disabled={signingActive || activeAction != null}
                  >
                    {activeAction === "reconcile" ? "RECONCILING…" : "RECONCILE AT VENUE"}
                  </button>
                ) : null}
                <button className="workspace-action" onClick={dismissActive}>
                  DISMISS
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

      {/* ------------------------------------------------- Intent history */}
      {signedIn ? (
        <section className="trade-panel" aria-label="Recent order intents">
          <div className="trade-panel-head">
            <span>RECENT INTENTS</span>
            <em>UP TO 10</em>
          </div>
          {ticketError && !activeIntent ? (
            <div className="trade-error" role="alert">
              <b>ORDER TICKET</b>
              <span>{ticketError}</span>
            </div>
          ) : null}
          {!intentsLoaded ? (
            <p className="trade-note">READING INTENT HISTORY…</p>
          ) : intentsError && intents.length === 0 ? (
            <div className="trade-error" role="alert">
              <b>INTENT HISTORY UNAVAILABLE</b>
              <span>{intentsError}</span>
              <button
                className="workspace-action"
                onClick={() => {
                  setIntentsLoaded(false);
                  setIntentsRetry((value) => value + 1);
                }}
              >
                RETRY
              </button>
            </div>
          ) : intents.length === 0 ? (
            <p className="trade-note">
              No testnet order intents yet. Previewing an order stores an immutable, risk-checked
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
                        {intent.symbol} · {intent.side === "buy" ? "BUY" : "SELL"} ·{" "}
                        {intent.size ?? "—"} @ {intent.limit_price}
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
                        {intent.status === "awaiting_signature" ? "VIEW & SIGN" : "VIEW"}
                      </button>
                      {intent.status === "awaiting_signature" ? (
                        <button
                          className="workspace-action is-danger"
                          onClick={() => void cancelIntent(intent.id)}
                          disabled={signingActive || busyForIntent}
                        >
                          {busyForIntent && intentAction?.action === "cancel" ? "CANCELLING…" : "CANCEL"}
                        </button>
                      ) : null}
                      {RECONCILABLE.has(intent.status) ? (
                        <button
                          className="workspace-action"
                          onClick={() => void reconcileIntent(intent.id)}
                          disabled={signingActive || busyForIntent}
                        >
                          {busyForIntent && intentAction?.action === "reconcile"
                            ? "RECONCILING…"
                            : "RECONCILE"}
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

      {/* -------------------------------------------------------- Mainnet */}
      <section className="trade-panel">
        <div className="trade-panel-head">
          <span>MAINNET EXECUTION LOCK</span>
          <em>HARD-LOCKED IN CODE</em>
        </div>
        <p className="trade-note">
          {mainnetNet?.reason ??
            "Real-money mainnet execution is locked pending legal, security and operational review gates. No configuration setting can enable it."}
        </p>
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
          Testnet signing uses {venueTestnet?.sdk ?? "@nktkas/hyperliquid"} with direct wallet L1
          actions. {capabilities?.disclosures[3] ?? "Testnet orders use mock funds and are not real-money trades."}
        </p>
      </section>

      {/* -------------------------------------------------------- Account */}
      <section className="trade-panel">
        <div className="trade-panel-head">
          <span>ACCOUNT &amp; CUSTODY</span>
          <em>NON-CUSTODIAL</em>
        </div>
        <p className="trade-note">
          Klurien stores only public addresses, immutable order intents and reported results. It
          never holds funds, private keys or signatures, and cannot sign or relay orders.
        </p>
        <button className="workspace-action" onClick={onOpenWallet}>
          OPEN WALLET &amp; ACCOUNT
        </button>
      </section>
    </aside>
  );
}
