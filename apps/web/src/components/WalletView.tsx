"use client";

import { useCallback, useEffect, useState } from "react";

import { ApiError, api } from "@/lib/api";
import { formatCompact, formatPrice, formatUtc } from "@/lib/format";
import { usePersistentState } from "@/lib/hooks";
import type { WalletLink } from "@/lib/types";
import {
  getBrowserWallet,
  getConnectedWallet,
  personalSign,
  shortAddress,
} from "@/lib/wallet";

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
    } catch (error) {
      setLinkError(errorMessage(error));
    } finally {
      setLinkBusy(false);
    }
  };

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
            Verify wallet ownership, inspect public Hyperliquid accounts and review positions.
            Klurien never holds funds or keys.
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
              Smart-contract wallets (EIP-1271) are not yet verified. No seed phrase, private key or
              signature is stored, and no gas is spent.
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
                        Chain {wallet.chain_id} · verified {formatUtc(wallet.verified_at)} ·{" "}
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
              inspect public positions. Klurien never asks for a seed phrase or private key.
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

            <div className="overview-stats">
              {[
                ["Account value", money(current?.state?.marginSummary.accountValue)],
                ["Withdrawable", money(current?.state?.withdrawable)],
                ["Margin used", money(current?.state?.crossMarginSummary.totalMarginUsed)],
                ["Maintenance", money(current?.state?.crossMaintenanceMarginUsed)],
                ["Unrealized PnL", money(unrealized)],
                ["Positions", String(positions.length)],
              ].map(([label, value]) => (
                <article className="overview-stat" key={label}>
                  <span>{label}</span>
                  <b>{value}</b>
                  <small>as reported</small>
                </article>
              ))}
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
    </section>
  );
}
