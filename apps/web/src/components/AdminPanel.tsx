"use client";

import { useEffect, useState } from "react";

import { ApiError, api } from "@/lib/api";
import { formatUtc } from "@/lib/format";
import type {
  AdminAuditEvent,
  AdminFetchRecord,
  AdminOverviewEnvelope,
  AdminUser,
} from "@/lib/types";
import Dialog from "./Dialog";

interface AdminPanelProps {
  open: boolean;
  onClose: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  return `${Math.round(bytes / 1_000)} KB`;
}

function describeAuditEvent(event: AdminAuditEvent): string {
  const { from, to } = event.payload;
  if (from !== undefined && to !== undefined) {
    if (event.action === "user.role_changed") {
      return `role: ${String(from)} → ${String(to)}`;
    }
    if (event.action === "user.status_changed") {
      const label = (value: unknown) => (value === true ? "active" : "disabled");
      return `status: ${label(from)} → ${label(to)}`;
    }
    return `${String(from)} → ${String(to)}`;
  }
  const keys = Object.keys(event.payload);
  return keys.length > 0 ? JSON.stringify(event.payload) : "—";
}

export default function AdminPanel({ open, onClose }: AdminPanelProps) {
  const [overview, setOverview] = useState<AdminOverviewEnvelope["data"] | null>(null);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [fetches, setFetches] = useState<AdminFetchRecord[]>([]);
  const [audit, setAudit] = useState<AdminAuditEvent[]>([]);
  const [auditTotal, setAuditTotal] = useState(0);
  const [auditAppendOnly, setAuditAppendOnly] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    Promise.all([api.adminOverview(), api.adminUsers(), api.adminFetches(), api.adminAudit(20)])
      .then(([overviewResponse, usersResponse, fetchesResponse, auditResponse]) => {
        if (!active) return;
        setOverview(overviewResponse.data);
        setUsers(usersResponse.data.users);
        setFetches(fetchesResponse.data.fetches);
        setAudit(auditResponse.data.events);
        setAuditTotal(auditResponse.meta.total);
        setAuditAppendOnly(auditResponse.meta.append_only);
        setError(null);
      })
      .catch((caught) => {
        if (active) setError(caught instanceof ApiError ? caught.message : "Could not load the admin center.");
      });
    return () => {
      active = false;
    };
  }, [open]);

  if (!open) return null;

  const updateUser = async (user: AdminUser, patch: { role?: string; is_active?: boolean }) => {
    if (busyId) return;
    setBusyId(user.id);
    setError(null);
    try {
      const response = await api.adminUpdateUser(user.id, patch);
      setUsers((previous) =>
        previous.map((item) => (item.id === user.id ? response.data.user : item)),
      );
      try {
        const [overviewResponse, auditResponse] = await Promise.all([
          api.adminOverview(),
          api.adminAudit(20),
        ]);
        setOverview(overviewResponse.data);
        setAudit(auditResponse.data.events);
        setAuditTotal(auditResponse.meta.total);
        setAuditAppendOnly(auditResponse.meta.append_only);
      } catch {
        setError("User updated, but the audit log could not be refreshed.");
      }
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Could not update the user.");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Dialog open={open} label="Administration" className="admin-panel" onClose={onClose}>
        <div className="command-head">
          <span className="command-kicker">ADMINISTRATION · OPERATIONS</span>
          <button className="command-close" onClick={onClose} aria-label="Close admin center">
            ESC
          </button>
        </div>

        <div className="admin-body">
          {error ? (
            <div className="command-error" role="alert">
              {error}
            </div>
          ) : null}

          <div className="admin-stats">
            <div className="admin-stat">
              <span>USERS</span>
              <b>{overview?.users.total ?? "…"}</b>
              <em>{overview ? `${overview.users.active} active · ${overview.users.admins} admin` : ""}</em>
            </div>
            <div className="admin-stat">
              <span>SESSIONS</span>
              <b>{overview?.sessions.active ?? "…"}</b>
              <em>active, unexpired</em>
            </div>
            <div className="admin-stat">
              <span>ALERTS</span>
              <b>{overview?.intelligence.alerts_active ?? "…"}</b>
              <em>{overview ? `${overview.intelligence.alert_events} events total` : ""}</em>
            </div>
            <div className="admin-stat">
              <span>BAR SETS</span>
              <b>{overview?.market_data.bar_sets ?? "…"}</b>
              <em>{overview ? `${overview.market_data.price_bars} bars` : ""}</em>
            </div>
            <div className="admin-stat">
              <span>FETCHES 24H</span>
              <b>{overview ? overview.market_data.provider_fetches_24h.ok : "…"}</b>
              <em className={overview?.market_data.provider_fetches_24h.error ? "value-warn" : ""}>
                {overview ? `${overview.market_data.provider_fetches_24h.error} failed` : ""}
              </em>
            </div>
            <div className="admin-stat">
              <span>DATABASE</span>
              <b>{overview ? formatBytes(overview.database_size_bytes) : "…"}</b>
              <em>{overview ? `${overview.user_state.api_keys_active} active keys` : ""}</em>
            </div>
          </div>

          <div className="admin-columns">
            <section className="admin-section" aria-label="Users">
              <div className="alert-column-head">
                <span>USERS</span>
                <span>{users.length}</span>
              </div>
              <div className="admin-table">
                {users.map((user) => (
                  <div className="admin-user-row" key={user.id}>
                    <div className="admin-user-main">
                      <span className="admin-user-email">{user.email}</span>
                      <span className="admin-user-sub">
                        {user.display_name} · joined {formatUtc(user.created_at, false)} ·{" "}
                        {user.is_active ? "active" : "disabled"}
                      </span>
                    </div>
                    <select
                      className="admin-select"
                      value={user.role}
                      disabled={busyId === user.id}
                      onChange={(event) => updateUser(user, { role: event.target.value })}
                      aria-label={`Role for ${user.email}`}
                    >
                      <option value="member">member</option>
                      <option value="admin">admin</option>
                    </select>
                    <button
                      className="workspace-action"
                      disabled={busyId === user.id}
                      onClick={() => updateUser(user, { is_active: !user.is_active })}
                    >
                      {user.is_active ? "DISABLE" : "ENABLE"}
                    </button>
                  </div>
                ))}
              </div>
            </section>

            <section className="admin-section" aria-label="Recent provider fetches">
              <div className="alert-column-head">
                <span>RECENT PROVIDER FETCHES</span>
                <span>{fetches.length}</span>
              </div>
              <div className="admin-table">
                {fetches.length === 0 ? (
                  <p className="command-hint alert-empty">No provider fetches recorded.</p>
                ) : (
                  fetches.map((fetch) => (
                    <div className="admin-fetch-row" key={fetch.id}>
                      <span className={`admin-fetch-status ${fetch.status === "ok" ? "value-up" : "value-down"}`}>
                        {fetch.status.toUpperCase()}
                      </span>
                      <span className="admin-fetch-provider">{fetch.provider}</span>
                      <span className="admin-fetch-symbol">{fetch.symbol ?? "—"}</span>
                      <span className="admin-fetch-dataset">{fetch.dataset}</span>
                      <span className="admin-fetch-latency">
                        {fetch.latency_ms != null ? `${fetch.latency_ms}ms` : "—"}
                      </span>
                      <span className="admin-fetch-time">{formatUtc(fetch.requested_at)}</span>
                    </div>
                  ))
                )}
              </div>
            </section>
          </div>

          <section className="admin-section admin-audit" aria-label="Administrative audit log">
            <div className="alert-column-head">
              <span>ADMIN AUDIT LOG</span>
              <span>
                {auditTotal} {auditTotal === 1 ? "event" : "events"}
                {auditAppendOnly ? " · append-only" : ""}
              </span>
            </div>
            <div className="admin-table admin-audit-table">
              {audit.length === 0 ? (
                <p className="command-hint alert-empty">No administrative changes recorded yet.</p>
              ) : (
                audit.map((event) => {
                  const detail = describeAuditEvent(event);
                  return (
                    <div
                      className="admin-audit-row"
                      key={event.id}
                      title={
                        `${event.action} · ${event.actor_email} → ${event.target_email ?? "—"}` +
                        ` · ${detail}${event.request_id ? ` · request ${event.request_id}` : ""}`
                      }
                    >
                      <span className="admin-audit-action">{event.action}</span>
                      <span className="admin-audit-actor">{event.actor_email}</span>
                      <span className="admin-audit-target">{event.target_email ?? "—"}</span>
                      <span className="admin-audit-detail">{detail}</span>
                      <span className="admin-audit-time">{formatUtc(event.created_at)}</span>
                    </div>
                  );
                })
              )}
            </div>
          </section>

          <div className="alert-foot">
            Admin role and active-status changes are recorded in the append-only audit log;
            entries cannot be updated, deleted or truncated. Counts are read from operational
            tables, not estimated. An admin cannot demote or disable their own account.
          </div>
        </div>
    </Dialog>
  );
}
