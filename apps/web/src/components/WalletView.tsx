"use client";

import { useEffect, useState } from "react";

import { formatCompact, formatPrice, formatUtc } from "@/lib/format";
import { usePersistentState } from "@/lib/hooks";

declare global {
  interface Window {
    ethereum?: {
      request: (args: { method: string; params?: unknown[] | object }) => Promise<unknown>;
    };
  }
}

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

const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;

async function postInfo<T>(body: unknown, signal: AbortSignal): Promise<T> {
  const response = await fetch("https://api.hyperliquid.xyz/info", {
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
  return side === "B" ? "BUY" : side === "A" ? "SELL" : side;
}

export default function WalletView() {
  const [address, setAddress] = usePersistentState<string>("klurien.walletAddress.v1", "");
  const [input, setInput] = useState(address);
  const [message, setMessage] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<WalletSnapshot>({
    key: "",
    state: null,
    orders: [],
    fills: [],
    error: null,
  });
  const validAddress = ADDRESS_RE.test(address);

  useEffect(() => {
    if (!validAddress) return;
    let active = true;
    let inFlight = false;
    let controller = new AbortController();

    const load = async () => {
      if (inFlight || document.visibilityState !== "visible") return;
      inFlight = true;
      controller = new AbortController();
      try {
        const [state, orders, fills] = await Promise.all([
          postInfo<ClearinghouseState>(
            { type: "clearinghouseState", user: address },
            controller.signal,
          ),
          postInfo<OpenOrder[]>({ type: "openOrders", user: address }, controller.signal),
          postInfo<UserFill[]>({ type: "userFills", user: address }, controller.signal),
        ]);
        if (active) {
          setSnapshot({ key: address, state, orders, fills: fills.slice(0, 25), error: null });
        }
      } catch (error) {
        if (!active) return;
        if (error instanceof DOMException && error.name === "AbortError") return;
        setSnapshot({
          key: address,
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
  }, [address, validAddress]);

  const connectWallet = async () => {
    const provider = window.ethereum;
    if (!provider) {
      setMessage("No browser wallet detected. Paste a public address instead.");
      return;
    }
    try {
      const accounts = await provider.request({ method: "eth_requestAccounts" });
      const first = Array.isArray(accounts) ? accounts[0] : null;
      if (typeof first === "string" && ADDRESS_RE.test(first)) {
        setInput(first);
        setAddress(first);
        setMessage(null);
      } else {
        setMessage("The wallet did not return a valid account.");
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Wallet connection was rejected.");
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

  const current = snapshot.key === address ? snapshot : null;
  const loading = validAddress && !current;
  const positions = current?.state?.assetPositions ?? [];
  const unrealized = positions.reduce(
    (sum, item) => sum + (number(item.position.unrealizedPnl) ?? 0),
    0,
  );

  return (
    <section className="wallet-view" aria-label="Wallet and account">
      <header className="overview-head">
        <div>
          <span className="state-kicker">SELF-CUSTODY ACCOUNT</span>
          <h2>Wallet</h2>
          <p>Public address connection, positions and orders. No keys, no signing, no custody.</p>
        </div>
        <div className="overview-source">
          <span>ACCOUNT SOURCE</span>
          <b>Hyperliquid</b>
          <small>{validAddress ? "public info endpoint" : "no address"}</small>
        </div>
      </header>

      <div className="wallet-connect">
        <label>
          <span>PUBLIC ADDRESS</span>
          <input
            value={input}
            onChange={(event) => setInput(event.target.value.trim())}
            placeholder="0x…"
            spellCheck={false}
            maxLength={42}
          />
        </label>
        <button className="workspace-action" onClick={loadAddress}>
          LOAD ADDRESS
        </button>
        <button className="workspace-action" onClick={connectWallet}>
          CONNECT WALLET
        </button>
        <span className="wallet-connect-note">ADDRESS ONLY · NO SIGNATURE REQUEST</span>
      </div>

      {message ? (
        <div className="overview-error" role="alert">
          <b>WALLET MESSAGE</b>
          <span>{message}</span>
        </div>
      ) : null}

      <div className="wallet-lock">
        <b>LIVE EXECUTION LOCKED</b>
        <span>
          This view can read a public account. It cannot place, sign, cancel or transfer anything.
          Real-money execution requires a licensed and reviewed order path.
        </span>
      </div>

      {!validAddress ? (
        <div className="wallet-empty">
          <span className="state-kicker">NO WALLET LOADED</span>
          <p>
            Connect a browser wallet for its public address, or paste any 0x address. Klurien never
            asks for a seed phrase or private key.
          </p>
        </div>
      ) : loading ? (
        <div className="wallet-empty">
          <span className="state-kicker">READING PUBLIC ACCOUNT</span>
          <p>Fetching Hyperliquid account state, open orders and recent fills.</p>
        </div>
      ) : current?.error ? (
        <div className="overview-error" role="alert">
          <b>ACCOUNT UNAVAILABLE</b>
          <span>{current.error}</span>
        </div>
      ) : (
        <>
          <div className="wallet-address-line">
            <span>{address}</span>
            <span>
              updated {current?.state?.time ? formatUtc(new Date(current.state.time).toISOString()) : "—"}
            </span>
          </div>

          <div className="overview-stats">
            {[
              ["ACCOUNT VALUE", money(current?.state?.marginSummary.accountValue)],
              ["WITHDRAWABLE", money(current?.state?.withdrawable)],
              ["MARGIN USED", money(current?.state?.crossMarginSummary.totalMarginUsed)],
              ["MAINTENANCE", money(current?.state?.crossMaintenanceMarginUsed)],
              ["UNREALIZED PNL", money(unrealized)],
              ["POSITIONS", String(positions.length)],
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
              <p className="overview-muted">No Hyperliquid perpetual positions for this address.</p>
            ) : (
              <div className="market-table-wrap">
                <table className="market-table">
                  <thead>
                    <tr>
                      <th>COIN</th>
                      <th>SIDE</th>
                      <th className="is-numeric">SIZE</th>
                      <th className="is-numeric">ENTRY</th>
                      <th className="is-numeric">VALUE</th>
                      <th className="is-numeric">UPNL</th>
                      <th className="is-numeric">ROE</th>
                      <th className="is-numeric">LEVERAGE</th>
                      <th className="is-numeric">LIQ.</th>
                    </tr>
                  </thead>
                  <tbody>
                    {positions.map(({ position }) => {
                      const size = number(position.szi) ?? 0;
                      return (
                        <tr className="market-row" key={position.coin}>
                          <td>{position.coin}</td>
                          <td className={size >= 0 ? "value-up" : "value-down"}>
                            {size >= 0 ? "LONG" : "SHORT"}
                          </td>
                          <td className="is-numeric">{Math.abs(size)}</td>
                          <td className="is-numeric">{formatPrice(number(position.entryPx), "price")}</td>
                          <td className="is-numeric">{money(position.positionValue)}</td>
                          <td className={`is-numeric ${(number(position.unrealizedPnl) ?? 0) >= 0 ? "value-up" : "value-down"}`}>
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
                          <td className="is-numeric">{formatPrice(number(position.liquidationPx), "price")}</td>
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
                        <th>COIN</th>
                        <th>SIDE</th>
                        <th className="is-numeric">SIZE</th>
                        <th className="is-numeric">LIMIT</th>
                        <th>PLACED</th>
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
                          <td className="is-numeric">{formatPrice(number(order.limitPx), "price")}</td>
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
                        <th>COIN</th>
                        <th>DIRECTION</th>
                        <th className="is-numeric">SIZE</th>
                        <th className="is-numeric">PRICE</th>
                        <th className="is-numeric">CLOSED PNL</th>
                        <th>FEE</th>
                      </tr>
                    </thead>
                    <tbody>
                      {current.fills.map((fill, index) => (
                        <tr className="market-row" key={`${fill.time}-${index}`}>
                          <td>{fill.coin}</td>
                          <td>{fill.dir}</td>
                          <td className="is-numeric">{fill.sz}</td>
                          <td className="is-numeric">{formatPrice(number(fill.px), "price")}</td>
                          <td className={`is-numeric ${(number(fill.closedPnl) ?? 0) >= 0 ? "value-up" : "value-down"}`}>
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
  );
}
