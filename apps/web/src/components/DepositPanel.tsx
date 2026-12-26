"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { ApiError, api } from "@/lib/api";
import type { OnrampAsset, OnrampConfig } from "@/lib/types";
import AddressQr from "./AddressQr";

interface DepositNetwork {
  id: string;
  label: string;
  chainId: number;
  explorer: string;
  note: string;
}

const DEPOSIT_NETWORKS: readonly DepositNetwork[] = [
  {
    id: "base",
    label: "Base",
    chainId: 8453,
    explorer: "https://basescan.org",
    note: "Low-fee Ethereum L2. A common choice for USDC and ETH.",
  },
  {
    id: "ethereum",
    label: "Ethereum",
    chainId: 1,
    explorer: "https://etherscan.io",
    note: "Ethereum mainnet. Sending here can cost more in gas than on an L2.",
  },
  {
    id: "optimism",
    label: "Optimism",
    chainId: 10,
    explorer: "https://optimistic.etherscan.io",
    note: "Ethereum L2. Check that the sender supports Optimism withdrawals.",
  },
  {
    id: "polygon",
    label: "Polygon",
    chainId: 137,
    explorer: "https://polygonscan.com",
    note: "Polygon PoS. POL is used for gas on this network.",
  },
  {
    id: "arbitrum",
    label: "Arbitrum",
    chainId: 42161,
    explorer: "https://arbiscan.io",
    note: "Common chain for Hyperliquid USDC funding. Card and bank purchases here are limited to ETH in this integration.",
  },
];

interface CheckoutLink {
  url: string;
  address: string;
  networkId: string;
  networkLabel: string;
  asset: string;
}

interface DepositPanelProps {
  signedIn: boolean;
  onRequestSignIn: () => void;
  /** Validated public EVM address, or "" when none is loaded. */
  address: string;
  onOpenWallet: () => void;
  onOpenOverview: () => void;
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "Unknown error";
}

function shortDisplay(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

function isAllowedCheckoutUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    const host = parsed.hostname.toLowerCase();
    return (
      parsed.protocol === "https:" && (host === "coinbase.com" || host.endsWith(".coinbase.com"))
    );
  } catch {
    return false;
  }
}

export default function DepositPanel({
  signedIn,
  onRequestSignIn,
  address,
  onOpenWallet,
  onOpenOverview,
}: DepositPanelProps) {
  const [networkId, setNetworkId] = useState("base");
  const [asset, setAsset] = useState("USDC");
  const [config, setConfig] = useState<OnrampConfig | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [configBusy, setConfigBusy] = useState(true);
  const [addressCopied, setAddressCopied] = useState(false);
  const [sessionBusy, setSessionBusy] = useState(false);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [checkout, setCheckout] = useState<CheckoutLink | null>(null);
  const requestSeq = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    const seq = requestSeq.current;
    api
      .onrampConfig(controller.signal)
      .then((response) => {
        if (seq !== requestSeq.current) return;
        setConfig(response.data);
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (seq !== requestSeq.current) return;
        setConfig(null);
        setConfigError(errorMessage(error));
      })
      .finally(() => {
        if (!controller.signal.aborted && seq === requestSeq.current) setConfigBusy(false);
      });
    return () => controller.abort();
  }, []);

  const retryConfig = useCallback(async () => {
    const seq = ++requestSeq.current;
    setConfigBusy(true);
    setConfigError(null);
    try {
      const response = await api.onrampConfig();
      if (seq !== requestSeq.current) return;
      setConfig(response.data);
    } catch (error) {
      if (seq !== requestSeq.current) return;
      setConfig(null);
      setConfigError(errorMessage(error));
    } finally {
      if (seq === requestSeq.current) setConfigBusy(false);
    }
  }, []);

  const network = DEPOSIT_NETWORKS.find((item) => item.id === networkId) ?? DEPOSIT_NETWORKS[0];
  const explorerHost = network.explorer.replace("https://", "");

  const onrampNetwork = config?.networks.find((item) => item.id === network.id) ?? null;
  const onrampAssets: OnrampAsset[] = onrampNetwork?.assets ?? [];
  const effectiveAsset =
    onrampAssets.find((item) => item.symbol === asset) ?? onrampAssets[0] ?? null;

  const providerName = config?.provider?.name ?? "Coinbase Onramp";
  const providerHost = config?.provider?.host ?? "pay.coinbase.com";

  const selectNetwork = (id: string) => {
    setNetworkId(id);
    const next = config?.networks.find((item) => item.id === id);
    setAsset(next?.assets[0]?.symbol ?? "USDC");
    setCheckout(null);
    setSessionError(null);
  };

  const selectAsset = (symbol: string) => {
    setAsset(symbol);
    setCheckout(null);
    setSessionError(null);
  };

  const copyAddress = async () => {
    if (!address) return;
    try {
      await navigator.clipboard.writeText(address);
      setAddressCopied(true);
      window.setTimeout(() => setAddressCopied(false), 2000);
    } catch {
      setAddressCopied(false);
    }
  };

  const startCheckout = async () => {
    if (sessionBusy || !address || !effectiveAsset || !config || config.status !== "ready") return;
    setSessionBusy(true);
    setSessionError(null);
    setCheckout(null);
    try {
      const response = await api.createOnrampSession(address, network.id, effectiveAsset.symbol);
      const url = response.data.onramp_url;
      if (!isAllowedCheckoutUrl(url)) {
        setSessionError(
          "The provider returned an unexpected checkout link. Nothing was opened.",
        );
        return;
      }
      setCheckout({
        url,
        address: response.data.address,
        networkId: response.data.network,
        networkLabel: response.data.network_label,
        asset: response.data.asset,
      });
    } catch (error) {
      setSessionError(errorMessage(error));
    } finally {
      setSessionBusy(false);
    }
  };

  const activeCheckout =
    checkout &&
    checkout.address === address &&
    checkout.networkId === network.id &&
    checkout.asset === effectiveAsset?.symbol
      ? checkout
      : null;

  let statusLabel = "Checking…";
  let statusClass = "is-checking";
  if (!configBusy && configError && !config) {
    statusLabel = "Unavailable";
    statusClass = "is-warn";
  } else if (config) {
    if (config.status === "ready") {
      statusLabel = "Ready";
      statusClass = "is-ready";
    } else if (config.status === "not_configured") {
      statusLabel = "Not configured";
      statusClass = "is-unavailable";
    } else if (config.status === "misconfigured") {
      statusLabel = "Misconfigured";
      statusClass = "is-warn";
    } else if (config.status === "disabled") {
      statusLabel = "Disabled";
      statusClass = "is-unavailable";
    } else {
      statusLabel = "Unavailable";
      statusClass = "is-unavailable";
    }
  }

  const disclosure =
    config?.note ??
    "Coinbase Onramp is a third-party hosted checkout. Klurien does not process payments, hold funds or receive wallet keys. Coinbase handles payment methods, identity checks, limits, fees and country availability, and delivers crypto on-chain to the wallet address you choose.";

  return (
    <section className="wallet-section" aria-labelledby="deposit-heading">
      <div className="wallet-section-head">
        <h3 id="deposit-heading">Deposit crypto</h3>
        <span className="wallet-chip">Non-custodial</span>
      </div>
      <p className="wallet-lead">
        Choose the network you are sending on to get the right address and warnings. To buy crypto
        with a card or bank transfer, use the third-party on-ramp in this panel; Klurien never
        holds funds or keys.
      </p>

      <div className="deposit-networks" role="group" aria-label="Deposit network">
        {DEPOSIT_NETWORKS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`deposit-network-btn ${network.id === item.id ? "is-active" : ""}`}
            aria-pressed={network.id === item.id}
            onClick={() => selectNetwork(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>
      <p className="deposit-note deposit-network-note">
        <b>{network.label}</b> · chain ID {network.chainId}. {network.note}
      </p>

      <div className="deposit-grid">
        <div className="deposit-card">
          <div className="deposit-card-head">
            <h4>{network.label} deposit address</h4>
            <span className="deposit-network-meta">Chain {network.chainId}</span>
          </div>

          {address ? (
            <div className="wallet-receive-grid">
              <div className="wallet-address-card">
                <span className="wallet-address-label">
                  Your public address · {network.label} only
                </span>
                <code className="deposit-address-code">{address}</code>
                <div className="deposit-actions">
                  <button
                    type="button"
                    className="workspace-action"
                    onClick={() => void copyAddress()}
                  >
                    {addressCopied ? "Copied" : "Copy address"}
                  </button>
                  <a
                    className="deposit-text-link"
                    href={`${network.explorer}/address/${address}`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    View on {explorerHost} ↗
                  </a>
                </div>
              </div>
              <AddressQr
                value={address}
                caption={`${network.label} only · scan with a wallet app`}
              />
            </div>
          ) : (
            <div className="wallet-signin">
              <b className="inline-kicker">No wallet address loaded</b>
              <p>
                Create or import a Klurien Wallet in this browser, or paste a public 0x address
                under My wallet. The same address receives on every EVM network listed here.
              </p>
              <div className="deposit-actions">
                <button type="button" className="workspace-action" onClick={onOpenWallet}>
                  Open Klurien Wallet
                </button>
                <button type="button" className="workspace-action" onClick={onOpenOverview}>
                  Paste an address
                </button>
              </div>
            </div>
          )}

          <p className="wallet-warning">
            Send only on {network.label} (chain ID {network.chainId}). A transfer on another
            network can be lost or need a manual recovery process, and Klurien cannot reverse or
            recover funds.
          </p>
        </div>

        <div className="deposit-card" aria-label="Buy crypto with card or bank">
          <div className="deposit-card-head">
            <h4>Buy with card or bank</h4>
            <span className={`deposit-status ${statusClass}`}>{statusLabel}</span>
          </div>

          {configBusy && !config ? (
            <p className="deposit-note">Checking on-ramp provider status…</p>
          ) : configError && !config ? (
            <>
              <div className="overview-error" role="alert">
                <b>On-ramp status unavailable</b>
                <span>{configError}</span>
              </div>
              <div className="deposit-actions">
                <button
                  type="button"
                  className="workspace-action"
                  onClick={() => void retryConfig()}
                  disabled={configBusy}
                >
                  {configBusy ? "Checking…" : "Retry status"}
                </button>
              </div>
              <p className="deposit-note">
                Buy crypto on an exchange you already use and send it to your {network.label}{" "}
                deposit address shown on this page.
              </p>
            </>
          ) : config && config.status === "not_configured" ? (
            <div className="deposit-state" role="status">
              <b>Card and bank purchases are not available yet</b>
              <p>
                This deployment has not connected a third-party on-ramp provider, so nothing is
                simulated or charged here. To fund your wallet today, buy crypto on an exchange you
                already use and send it to the {network.label} deposit address shown on this page.
              </p>
              <details className="section-disclosure deposit-operator-details">
                <summary>Setup details for operators</summary>
                <p className="deposit-note">
                  Missing server configuration:{" "}
                  {config.missing_configuration.join(", ") || "provider API key"}. Live fiat
                  purchases stay off until the server has provider credentials.
                </p>
              </details>
            </div>
          ) : config && config.status === "misconfigured" ? (
            <div className="deposit-state" role="status">
              <b>Fiat purchases are misconfigured</b>
              <p>
                {config.configuration_error ??
                  "The provider credentials could not be loaded on the server."}
              </p>
              <p>
                Card and bank purchases stay disabled until the server configuration is fixed. Use
                an exchange and send crypto to the {network.label} deposit address shown on this
                page in the meantime.
              </p>
            </div>
          ) : config && config.status === "disabled" ? (
            <div className="deposit-state" role="status">
              <b>Fiat purchases are disabled</b>
              <p>
                Card and bank purchases are turned off on this deployment. Use an exchange and send
                crypto to the {network.label} deposit address shown on this page.
              </p>
            </div>
          ) : config && config.status === "ready" ? (
            !onrampNetwork || !effectiveAsset ? (
              <p className="deposit-note">
                {providerName} does not list {network.label} in this build. Choose another network
                above, or buy on an exchange and send the asset to your {network.label} address.
              </p>
            ) : !signedIn ? (
              <div className="wallet-signin">
                <b className="inline-kicker">Sign in required to buy</b>
                <p>
                  Klurien creates checkout links only for signed-in accounts. Only your public
                  wallet address is shared with {providerName}; card details and identity checks
                  stay with the provider.
                </p>
                <button type="button" className="workspace-action" onClick={onRequestSignIn}>
                  Sign in
                </button>
              </div>
            ) : !address ? (
              <div className="wallet-signin">
                <b className="inline-kicker">Wallet address needed</b>
                <p>
                  Load or create your own address first. Purchased crypto is delivered on-chain to
                  that address and cannot be redirected by Klurien.
                </p>
                <div className="deposit-actions">
                  <button type="button" className="workspace-action" onClick={onOpenWallet}>
                    Open Klurien Wallet
                  </button>
                  <button type="button" className="workspace-action" onClick={onOpenOverview}>
                    Paste an address
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="deposit-asset-row">
                  <span className="deposit-field-label">
                    Asset to buy on {network.label}
                  </span>
                  <div className="deposit-assets" role="group" aria-label="Asset to buy">
                    {onrampAssets.map((item) => (
                      <button
                        key={item.symbol}
                        type="button"
                        className={`deposit-network-btn ${
                          effectiveAsset.symbol === item.symbol ? "is-active" : ""
                        }`}
                        aria-pressed={effectiveAsset.symbol === item.symbol}
                        title={item.name}
                        onClick={() => selectAsset(item.symbol)}
                      >
                        {item.symbol}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="deposit-destination">
                  <span className="deposit-field-label">
                    Delivered to your public address
                  </span>
                  <code>{address}</code>
                </div>

                <div className="deposit-actions">
                  <button
                    type="button"
                    className="deposit-primary"
                    onClick={() => void startCheckout()}
                    disabled={sessionBusy}
                  >
                    {sessionBusy
                      ? "Creating single-use link…"
                      : `Create ${providerName} checkout link`}
                  </button>
                </div>

                {sessionError ? (
                  <div className="overview-error" role="alert">
                    <b>Checkout link unavailable</b>
                    <span>{sessionError}</span>
                  </div>
                ) : null}

                {activeCheckout ? (
                  <div className="deposit-checkout" role="status">
                    <b>Single-use checkout link ready</b>
                    <span>
                      Buy {activeCheckout.asset} on {activeCheckout.networkLabel} and deliver it to{" "}
                      {shortDisplay(activeCheckout.address)}. The link is for one checkout; create
                      a new link if it expires or you change the asset or network.
                    </span>
                    <a
                      className="deposit-primary"
                      href={activeCheckout.url}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Continue to {providerName} ↗
                    </a>
                    <small>
                      Opens on {providerHost} · only your public address is shared with the
                      provider.
                    </small>
                  </div>
                ) : null}
              </>
            )
          ) : null}

          <p className="deposit-note">
            {disclosure}
            {config?.status === "ready"
              ? " Availability depends on your country or state and is confirmed by the provider when checkout opens."
              : ""}
          </p>
        </div>
      </div>

      <details className="section-disclosure deposit-disclosure">
        <summary>Before you send: network, memo and wrong-network checks</summary>
        <dl className="wallet-terms deposit-terms">
          <div>
            <dt>Network</dt>
            <dd>
              The blockchain that carries the asset. The sender must choose {network.label} (chain
              ID {network.chainId}); the same ticker can exist on other networks.
            </dd>
          </div>
          <div>
            <dt>Memo / tag</dt>
            <dd>
              Self-custody EVM addresses receive without a memo or tag. If a sender asks for one,
              stop and check the address.
            </dd>
          </div>
          <div>
            <dt>Wrong network</dt>
            <dd>
              Transfers on a different network can be unrecoverable. Klurien cannot reverse or
              recover funds.
            </dd>
          </div>
          <div>
            <dt>Address checks</dt>
            <dd>
              Compare the first and last characters with this page and confirm the address in your
              own wallet before sending.
            </dd>
          </div>
        </dl>
      </details>

      <div className="deposit-hyperliquid">
        <b>Funding Hyperliquid trading</b>
        <p>
          Hyperliquid perpetuals use USDC as collateral. Its docs describe depositing USDC on
          Arbitrum (with a little ETH for gas to deposit) through the deposit page; the deposit
          window also accepts USDC sent on Ethereum, Base or Polygon to the deposit address it
          shows. Trading on Hyperliquid is gas-free. Klurien only reads your account and never
          signs or broadcasts deposits — confirm the address and network on Hyperliquid before
          sending.
        </p>
        <div className="deposit-actions">
          <a
            className="deposit-text-link"
            href="https://app.hyperliquid.xyz/trade"
            target="_blank"
            rel="noopener noreferrer"
          >
            Open Hyperliquid deposit ↗
          </a>
          <a
            className="deposit-text-link"
            href="https://hyperliquid.gitbook.io/hyperliquid-docs/onboarding/how-to-start-trading"
            target="_blank"
            rel="noopener noreferrer"
          >
            Official funding guide ↗
          </a>
        </div>
      </div>
    </section>
  );
}
