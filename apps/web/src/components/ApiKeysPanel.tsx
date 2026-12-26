"use client";

import { useEffect, useState } from "react";

import { ApiError, api } from "@/lib/api";
import { formatUtc, relativeAge } from "@/lib/format";
import type { ApiKeyRecord } from "@/lib/types";
import Dialog from "./Dialog";

interface ApiKeysPanelProps {
  open: boolean;
  signedIn: boolean;
  onClose: () => void;
  onRequestSignIn: () => void;
}

const SCOPE_OPTIONS = ["read", "write"];

export default function ApiKeysPanel({
  open,
  signedIn,
  onClose,
  onRequestSignIn,
}: ApiKeysPanelProps) {
  const [keys, setKeys] = useState<ApiKeyRecord[]>([]);
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>(["read"]);
  const [expiry, setExpiry] = useState("");
  const [secret, setSecret] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open || !signedIn) return;
    let active = true;
    api
      .apiKeys()
      .then((response) => {
        if (active) setKeys(response.data.api_keys);
      })
      .catch((caught) => {
        if (active) setError(caught instanceof ApiError ? caught.message : "Could not load API keys.");
      });
    return () => {
      active = false;
    };
  }, [open, signedIn]);

  if (!open) return null;

  const toggleScope = (scope: string) => {
    setScopes((previous) =>
      previous.includes(scope) ? previous.filter((item) => item !== scope) : [...previous, scope],
    );
  };

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (scopes.length === 0) {
      setError("Select at least one scope.");
      return;
    }
    setBusy(true);
    setError(null);
    setCopied(false);
    try {
      const response = await api.createApiKey(
        name.trim() || "Untitled key",
        scopes,
        expiry ? Number(expiry) : null,
      );
      setKeys((previous) => [response.data.api_key, ...previous]);
      setSecret(response.data.secret);
      setName("");
      setExpiry("");
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Could not create the API key.");
    } finally {
      setBusy(false);
    }
  };

  const close = () => {
    setSecret(null);
    setCopied(false);
    setError(null);
    onClose();
  };

  const revoke = async (key: ApiKeyRecord) => {
    if (busy) return;
    if (!window.confirm(`Revoke ${key.name}? This cannot be undone.`)) return;
    setBusy(true);
    setError(null);
    try {
      const response = await api.revokeApiKey(key.id);
      setKeys(response.data.api_keys);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Could not revoke the API key.");
    } finally {
      setBusy(false);
    }
  };

  const copySecret = async () => {
    if (!secret) return;
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("Clipboard access is unavailable; select the key manually.");
    }
  };

  return (
    <Dialog open={open} label="API keys" className="api-keys-panel" onClose={close}>
        <div className="command-head">
          <span className="command-kicker">ACCOUNT · API KEYS</span>
          <button type="button" className="command-close" onClick={close} aria-label="Close API keys">
            Close ✕
          </button>
        </div>

        {!signedIn ? (
          <div className="workspace-signed-out">
            <p>Sign in to create and revoke API keys.</p>
            <button className="auth-submit" onClick={onRequestSignIn}>
              SIGN IN
            </button>
          </div>
        ) : (
          <>
            {secret ? (
              <div className="api-secret">
                <div className="api-secret-head">
                  <span>NEW KEY · SHOWN ONCE</span>
                  <button className="workspace-action" onClick={copySecret}>
                    {copied ? "COPIED" : "COPY"}
                  </button>
                </div>
                <code className="api-secret-value">{secret}</code>
                <p>
                  Store it now. Only its SHA-256 hash is kept on the server. Use it as
                  <code> Authorization: Bearer &lt;key&gt;</code>.
                </p>
              </div>
            ) : null}

            <form className="api-key-form" onSubmit={create}>
              <label className="alert-field api-key-name">
                <span>NAME</span>
                <input
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  maxLength={60}
                  placeholder="Research notebook"
                />
              </label>
              <div className="api-key-scopes" role="group" aria-label="Key scopes">
                <span>SCOPES</span>
                {SCOPE_OPTIONS.map((scope) => (
                  <label key={scope} className="api-scope">
                    <input
                      type="checkbox"
                      checked={scopes.includes(scope)}
                      onChange={() => toggleScope(scope)}
                    />
                    {scope.toUpperCase()}
                  </label>
                ))}
              </div>
              <label className="alert-field api-key-expiry">
                <span>EXPIRES IN DAYS</span>
                <input
                  type="number"
                  min={1}
                  max={3650}
                  value={expiry}
                  onChange={(event) => setExpiry(event.target.value)}
                  placeholder="never"
                />
              </label>
              <button className="auth-submit" type="submit" disabled={busy}>
                {busy ? "WORKING…" : "CREATE KEY"}
              </button>
            </form>

            {error ? (
              <div className="command-error" role="alert">
                {error}
              </div>
            ) : null}

            <div className="api-key-list">
              <div className="alert-column-head">
                <span>ACTIVE KEYS</span>
                <span>{keys.length}</span>
              </div>
              {keys.length === 0 ? (
                <p className="command-hint alert-empty">No active API keys.</p>
              ) : (
                keys.map((key) => (
                  <div className="api-key-row" key={key.id}>
                    <div className="api-key-main">
                      <span className="api-key-title">
                        {key.name} <em>klk_{key.prefix}_…</em>
                      </span>
                      <span className="api-key-sub">
                        {key.scopes.join(" · ")} · created {formatUtc(key.created_at)} ·{" "}
                        {key.last_used_at ? `used ${relativeAge(key.last_used_at)}` : "never used"} ·{" "}
                        {key.expires_at ? `expires ${formatUtc(key.expires_at)}` : "no expiry"}
                      </span>
                    </div>
                    <button
                      className="workspace-action is-danger"
                      onClick={() => revoke(key)}
                      disabled={busy}
                      aria-label={`Revoke ${key.name}`}
                    >
                      REVOKE
                    </button>
                  </div>
                ))
              )}
            </div>

            <div className="alert-foot">
              Keys authenticate as you over <code>Authorization: Bearer</code>. Read-only keys cannot
              modify watchlists, workspaces, alerts or keys. Revocation is immediate.
            </div>
          </>
        )}
    </Dialog>
  );
}
