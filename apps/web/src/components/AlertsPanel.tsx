"use client";

import { useEffect, useState } from "react";

import { ApiError, api } from "@/lib/api";
import { formatPct, formatPrice, formatUtc, relativeAge } from "@/lib/format";
import type { AlertEventRecord, AlertKind, AlertRecord } from "@/lib/types";

interface AlertsPanelProps {
  open: boolean;
  signedIn: boolean;
  defaultSymbol: string;
  onClose: () => void;
  onRequestSignIn: () => void;
}

const KIND_LABELS: Record<AlertKind, string> = {
  price_above: "PRICE ABOVE",
  price_below: "PRICE BELOW",
  pct_change_above: "CHANGE % ABOVE",
  pct_change_below: "CHANGE % BELOW",
};

const KINDS = Object.keys(KIND_LABELS) as AlertKind[];

export default function AlertsPanel({
  open,
  signedIn,
  defaultSymbol,
  onClose,
  onRequestSignIn,
}: AlertsPanelProps) {
  const [alerts, setAlerts] = useState<AlertRecord[]>([]);
  const [events, setEvents] = useState<AlertEventRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [symbol, setSymbol] = useState(defaultSymbol);
  const [kind, setKind] = useState<AlertKind>("price_above");
  const [threshold, setThreshold] = useState("");
  const [cooldown, setCooldown] = useState(300);

  useEffect(() => {
    if (!open || !signedIn) return;
    let active = true;
    const load = async () => {
      try {
        const [alertResponse, eventResponse] = await Promise.all([
          api.alerts(),
          api.alertEvents(),
        ]);
        if (!active) return;
        setAlerts(alertResponse.data.alerts);
        setEvents(eventResponse.data.events);
        setError(null);
      } catch (caught) {
        if (active) setError(caught instanceof ApiError ? caught.message : "Could not load alerts.");
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 30_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [open, signedIn]);

  if (!open) return null;

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    const value = Number(threshold);
    if (busy || !Number.isFinite(value) || value <= 0) {
      setError("Threshold must be a positive number.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const response = await api.createAlert(symbol, kind, value, cooldown);
      setAlerts((previous) => [response.data.alert, ...previous]);
      setThreshold("");
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Could not create the alert.");
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (alert: AlertRecord) => {
    try {
      const response = await api.updateAlert(alert.id, { is_active: !alert.is_active });
      setAlerts((previous) =>
        previous.map((item) => (item.id === alert.id ? response.data.alert : item)),
      );
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Could not update the alert.");
    }
  };

  const remove = async (alert: AlertRecord) => {
    try {
      await api.deleteAlert(alert.id);
      setAlerts((previous) => previous.filter((item) => item.id !== alert.id));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Could not delete the alert.");
    }
  };

  return (
    <div className="command-backdrop" role="presentation" onMouseDown={onClose}>
      <div
        className="alerts-panel"
        role="dialog"
        aria-modal="true"
        aria-label="Alerts"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="command-head">
          <span className="command-kicker">ALERTS · SERVER-SIDE EVALUATION · IN-APP DELIVERY</span>
          <button className="command-close" onClick={onClose} aria-label="Close alerts">
            ESC
          </button>
        </div>

        {!signedIn ? (
          <div className="workspace-signed-out">
            <p>Sign in to create alerts. Evaluation runs on the server, not in this tab.</p>
            <button className="auth-submit" onClick={onRequestSignIn}>
              SIGN IN
            </button>
          </div>
        ) : (
          <>
            <form className="alert-form" onSubmit={create}>
              <label className="alert-field alert-field-symbol">
                <span>SYMBOL</span>
                <input
                  value={symbol}
                  onChange={(event) => setSymbol(event.target.value.toUpperCase())}
                  maxLength={32}
                  required
                />
              </label>
              <label className="alert-field">
                <span>CONDITION</span>
                <select value={kind} onChange={(event) => setKind(event.target.value as AlertKind)}>
                  {KINDS.map((item) => (
                    <option key={item} value={item}>
                      {KIND_LABELS[item]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="alert-field">
                <span>THRESHOLD</span>
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={threshold}
                  onChange={(event) => setThreshold(event.target.value)}
                  placeholder={kind.startsWith("pct") ? "2.0" : "250.00"}
                  required
                />
              </label>
              <label className="alert-field">
                <span>COOLDOWN (S)</span>
                <input
                  type="number"
                  min={30}
                  max={86400}
                  value={cooldown}
                  onChange={(event) => setCooldown(Number(event.target.value))}
                  required
                />
              </label>
              <button className="auth-submit" type="submit" disabled={busy}>
                {busy ? "SAVING…" : "CREATE ALERT"}
              </button>
            </form>

            {error ? (
              <div className="command-error" role="alert">
                {error}
              </div>
            ) : null}

            <div className="alert-columns">
              <div className="alert-column">
                <div className="alert-column-head">
                  <span>RULES</span>
                  <span>{alerts.length}</span>
                </div>
                <div className="alert-list">
                  {alerts.length === 0 ? (
                    <p className="command-hint alert-empty">No alert rules yet.</p>
                  ) : (
                    alerts.map((alert) => (
                      <div className={`alert-row ${alert.is_active ? "" : "is-paused"}`} key={alert.id}>
                        <div className="alert-row-main">
                          <span className="alert-row-title">
                            {alert.symbol} · {KIND_LABELS[alert.kind]} {formatPrice(alert.threshold)}
                          </span>
                          <span className="alert-row-sub">
                            cooldown {alert.cooldown_s}s ·{" "}
                            {alert.last_triggered_at
                              ? `last fired ${relativeAge(alert.last_triggered_at)}`
                              : "never fired"}
                          </span>
                        </div>
                        <button className="workspace-action" onClick={() => toggle(alert)}>
                          {alert.is_active ? "PAUSE" : "RESUME"}
                        </button>
                        <button
                          className="workspace-action is-danger"
                          onClick={() => remove(alert)}
                          aria-label={`Delete ${alert.symbol} alert`}
                        >
                          DELETE
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div className="alert-column">
                <div className="alert-column-head">
                  <span>TRIGGER HISTORY</span>
                  <span>{events.length}</span>
                </div>
                <div className="alert-list">
                  {events.length === 0 ? (
                    <p className="command-hint alert-empty">
                      No triggers recorded. Events appear here after the server evaluates a rule
                      against a real quote.
                    </p>
                  ) : (
                    events.map((event) => (
                      <div className="alert-event" key={event.id}>
                        <div className="alert-event-top">
                          <span className="alert-event-message">{event.message}</span>
                          <span className="alert-event-time">{formatUtc(event.triggered_at)}</span>
                        </div>
                        <div className="alert-event-meta">
                          <span>provider {event.provider ?? "—"}</span>
                          <span>
                            observed{" "}
                            {event.kind.startsWith("pct")
                              ? formatPct(event.observed_value)
                              : formatPrice(event.observed_value)}
                          </span>
                          <span>
                            delivery {event.delivered ? "sent" : "in-app only"}
                          </span>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>

            <div className="alert-foot">
              Rules are evaluated by the API every ~30 s while it runs. Delivery is in-app only:
              no email or webhook transport is configured, so events are stored and shown here.
            </div>
          </>
        )}
      </div>
    </div>
  );
}
