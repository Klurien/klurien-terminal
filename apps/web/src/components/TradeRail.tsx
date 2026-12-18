"use client";

import { useState } from "react";

import { formatCompact, formatPrice, formatUtc } from "@/lib/format";
import { useNow } from "@/lib/hooks";

interface TradeRailProps {
  symbol: string;
  price: number | null;
  priceSource: string | null;
  at: number | null;
  onOpenWallet: () => void;
}

export default function TradeRail({ symbol, price, priceSource, at, onOpenWallet }: TradeRailProps) {
  const [sizeUsd, setSizeUsd] = useState("1000");
  const [leverage, setLeverage] = useState(2);
  const [side, setSide] = useState<"long" | "short">("long");
  const now = useNow(5_000);

  const notional = Number(sizeUsd);
  const validNotional = Number.isFinite(notional) && notional > 0;
  const quantity = price && validNotional ? notional / price : null;
  const fee = validNotional ? notional * 0.001 : null;
  const margin = validNotional ? notional / leverage : null;
  const fresh = at != null && (now === 0 || now - at < 30_000);

  return (
    <aside className="trade-rail" aria-label="Position calculator and account">
      <section className="trade-panel">
        <div className="trade-panel-head">
          <span>POSITION CALCULATOR</span>
          <em>{symbol}</em>
        </div>

        <div className="trade-price">
          <span>{fresh ? "MARKET" : "LAST KNOWN"}</span>
          <b>{price != null ? formatPrice(price, "price") : "—"}</b>
          <small>
            {priceSource ?? "NO PRICE"} · {at ? formatUtc(new Date(at).toISOString()) : "NO TIMESTAMP"}
          </small>
        </div>

        <div className="trade-toggle" role="group" aria-label="Position side">
          <button
            className={side === "long" ? "is-active is-long" : ""}
            onClick={() => setSide("long")}
            aria-pressed={side === "long"}
          >
            LONG
          </button>
          <button
            className={side === "short" ? "is-active is-short" : ""}
            onClick={() => setSide("short")}
            aria-pressed={side === "short"}
          >
            SHORT
          </button>
        </div>

        <label className="trade-field">
          <span>SIZE · USD</span>
          <input
            type="number"
            min={1}
            step={100}
            value={sizeUsd}
            onChange={(event) => setSizeUsd(event.target.value)}
          />
        </label>

        <label className="trade-field">
          <span>LEVERAGE · {leverage}×</span>
          <input
            type="range"
            min={1}
            max={10}
            step={1}
            value={leverage}
            onChange={(event) => setLeverage(Number(event.target.value))}
          />
        </label>

        <div className="trade-preview">
          <div>
            <span>QUANTITY</span>
            <b>{quantity != null ? formatPrice(quantity, "price") : "—"}</b>
          </div>
          <div>
            <span>NOTIONAL</span>
            <b>{validNotional ? `$${formatCompact(notional)}` : "—"}</b>
          </div>
          <div>
            <span>MARGIN</span>
            <b>{margin != null ? `$${formatCompact(margin)}` : "—"}</b>
          </div>
          <div>
            <span>EST. FEE · 10 BPS</span>
            <b>{fee != null ? `$${formatCompact(fee)}` : "—"}</b>
          </div>
          <div>
            <span>LIQUIDATION</span>
            <b>VENUE DEPENDENT</b>
          </div>
        </div>

        <button className="trade-submit" disabled>
          LIVE EXECUTION LOCKED
        </button>
        <p className="trade-note">
          Preview only. No order is signed, routed or submitted. Liquidation depends on venue margin
          tiers and cannot be honestly estimated from this calculator alone.
        </p>
      </section>

      <section className="trade-panel">
        <div className="trade-panel-head">
          <span>ACCOUNT</span>
          <em>READ-ONLY</em>
        </div>
        <p className="trade-note">
          Connect a public wallet address to inspect positions, open orders and fills.
        </p>
        <button className="workspace-action" onClick={onOpenWallet}>
          OPEN WALLET
        </button>
      </section>
    </aside>
  );
}
