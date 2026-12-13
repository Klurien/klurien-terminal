"use client";

import { useState } from "react";

import { ApiError, api } from "@/lib/api";

interface AuthPanelProps {
  open: boolean;
  onClose: () => void;
  onSuccess: () => void;
}

type Mode = "login" | "register";

export default function AuthPanel({ open, onClose, onSuccess }: AuthPanelProps) {
  const [mode, setMode] = useState<Mode>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  if (!open) return null;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const response =
        mode === "login"
          ? await api.login(email, password)
          : await api.register(email, password, displayName);
      if (response.data.authenticated) {
        onSuccess();
        onClose();
      } else {
        setError("The API did not start a session.");
      }
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Authentication failed.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="command-backdrop" role="presentation" onMouseDown={onClose}>
      <div
        className="auth-panel"
        role="dialog"
        aria-modal="true"
        aria-label="Sign in to Klurien"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="command-head">
          <span className="command-kicker">KLURIEN IDENTITY</span>
          <button className="command-close" onClick={onClose} aria-label="Close sign in">
            ESC
          </button>
        </div>

        <div className="auth-tabs" role="tablist" aria-label="Authentication mode">
          <button
            role="tab"
            aria-selected={mode === "login"}
            className={`auth-tab ${mode === "login" ? "is-active" : ""}`}
            onClick={() => setMode("login")}
          >
            SIGN IN
          </button>
          <button
            role="tab"
            aria-selected={mode === "register"}
            className={`auth-tab ${mode === "register" ? "is-active" : ""}`}
            onClick={() => setMode("register")}
          >
            CREATE ACCOUNT
          </button>
        </div>

        <form className="auth-form" onSubmit={submit}>
          {mode === "register" ? (
            <label className="auth-field">
              <span>DISPLAY NAME</span>
              <input
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                autoComplete="name"
                maxLength={80}
                required
              />
            </label>
          ) : null}

          <label className="auth-field">
            <span>EMAIL</span>
            <input
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              autoComplete="email"
              maxLength={254}
              required
            />
          </label>

          <label className="auth-field">
            <span>PASSWORD</span>
            <input
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete={mode === "login" ? "current-password" : "new-password"}
              minLength={mode === "register" ? 10 : 1}
              maxLength={200}
              required
            />
            {mode === "register" ? (
              <em className="auth-hint">Minimum 10 characters. Stored as a scrypt hash.</em>
            ) : null}
          </label>

          {error ? (
            <div className="auth-error" role="alert">
              {error}
            </div>
          ) : null}

          <div className="auth-actions">
            <span className="auth-note">
              Session cookie is httpOnly; only its hash is stored server-side.
            </span>
            <button className="auth-submit" type="submit" disabled={submitting}>
              {submitting ? "WORKING…" : mode === "login" ? "SIGN IN" : "CREATE ACCOUNT"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
