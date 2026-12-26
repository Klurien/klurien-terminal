"use client";

import { useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";

import {
  AUTO_LOCK_OPTIONS,
  EMBEDDED_CHAINS,
  addEmbeddedAccount,
  changeEmbeddedPassword,
  createEmbeddedWallet,
  importEmbeddedWallet,
  lockEmbeddedWalletNow,
  markEmbeddedWalletBackedUp,
  resetEmbeddedWallet,
  revealEmbeddedPrivateKey,
  revealEmbeddedRecoveryPhrase,
  setEmbeddedAutoLock,
  switchEmbeddedAccount,
  switchEmbeddedChain,
  unlockEmbeddedWallet,
  useEmbeddedWallet,
  type EmbeddedWalletSnapshot,
  type ImportKind,
} from "@/lib/embeddedWallet";
import type { WalletLink } from "@/lib/types";
import { sameAddress, shortAddress } from "@/lib/wallet";
import Dialog from "./Dialog";

interface EmbeddedWalletPanelProps {
  signedIn: boolean;
  onRequestSignIn: () => void;
  linkedWallets: WalletLink[];
  onLinkWallet: (label: string | null) => Promise<string>;
  onAddressChange: (address: string) => void;
  onOpenOnchain: () => void;
  onOpenDeposit: () => void;
  onOpenMyWallet: () => void;
}

type NoticeTone = "ok" | "warn" | "error";

interface Notice {
  tone: NoticeTone;
  text: string;
}

const SEED_CHECK_INDICES = [2, 6, 10] as const;
const MIN_PASSWORD_LENGTH = 8;

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "The wallet request failed.";
}

function chainFor(id: number) {
  return EMBEDDED_CHAINS.find((chain) => chain.id === id) ?? EMBEDDED_CHAINS[0];
}

function formatNativeBalance(wei: bigint): string {
  const base = BigInt(10) ** BigInt(18);
  const zero = BigInt(0);
  const whole = wei / base;
  const fraction = wei % base;
  const wholeText = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  if (fraction === zero) return wholeText;
  const digits = fraction.toString().padStart(18, "0").slice(0, 6);
  if (whole === zero && Number(digits) === 0) return "<0.000001";
  const trimmed = digits.replace(/0+$/, "") || "0";
  return `${wholeText}.${trimmed}`;
}

function NoticeBanner({ notice, onDismiss }: { notice: Notice | null; onDismiss: () => void }) {
  if (!notice) return null;
  return (
    <div
      className={`kw-alert kw-alert-${notice.tone}`}
      role={notice.tone === "error" ? "alert" : "status"}
    >
      <span>{notice.text}</span>
      <button
        type="button"
        className="kw-alert-close"
        onClick={onDismiss}
        aria-label="Dismiss message"
      >
        ×
      </button>
    </div>
  );
}

function SeedPhraseGrid({ words }: { words: string[] }) {
  return (
    <ol className="kw-seed-grid" aria-label="Recovery phrase words">
      {words.map((word, index) => (
        <li key={`${index}-${word}`}>
          <span>{index + 1}</span>
          <b>{word}</b>
        </li>
      ))}
    </ol>
  );
}

function SeedWordConfirm({
  values,
  onChange,
  disabled = false,
}: {
  values: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
}) {
  return (
    <div className="kw-seed-confirm">
      {SEED_CHECK_INDICES.map((wordIndex, slot) => (
        <label className="kw-field" key={wordIndex}>
          <span>Word #{wordIndex + 1}</span>
          <input
            value={values[slot] ?? ""}
            onChange={(event) => {
              const next = [...values];
              next[slot] = event.target.value;
              onChange(next);
            }}
            placeholder={`Enter word ${wordIndex + 1}`}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            disabled={disabled}
          />
        </label>
      ))}
    </div>
  );
}

function seedWordsMatch(words: string[], values: string[]): boolean {
  return SEED_CHECK_INDICES.every(
    (wordIndex, slot) => (values[slot] ?? "").trim().toLowerCase() === words[wordIndex],
  );
}

function DialogHeader({
  kicker,
  title,
  onClose,
  closeLabel,
}: {
  kicker: string;
  title: string;
  onClose: () => void;
  closeLabel: string;
}) {
  return (
    <div className="kw-dialog-head">
      <div>
        <span className="kw-dialog-kicker">{kicker}</span>
        <b>{title}</b>
      </div>
      <button type="button" className="command-close" onClick={onClose} aria-label={closeLabel}>
        Close ✕
      </button>
    </div>
  );
}

/* --------------------------------------------------------- create dialog */

function CreateWalletDialog({
  open,
  onClose,
  onNotice,
}: {
  open: boolean;
  onClose: () => void;
  onNotice: (notice: Notice) => void;
}) {
  const [step, setStep] = useState<"password" | "backup" | "confirm">("password");
  const [password, setPassword] = useState("");
  const [passwordConfirm, setPasswordConfirm] = useState("");
  const [mnemonic, setMnemonic] = useState("");
  const [confirmWords, setConfirmWords] = useState(["", "", ""]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const words = useMemo(() => (mnemonic ? mnemonic.split(" ") : []), [mnemonic]);

  const handleClose = () => {
    if (busy) return;
    if (mnemonic) {
      onNotice({
        tone: "warn",
        text: "Wallet created, but backup is not finished. Use “Back up now” on the wallet card before adding funds.",
      });
    }
    onClose();
  };

  const submitPassword = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError(null);
    if (password.length < MIN_PASSWORD_LENGTH) {
      setError(`Use a wallet password with at least ${MIN_PASSWORD_LENGTH} characters.`);
      return;
    }
    if (password !== passwordConfirm) {
      setError("The two passwords do not match.");
      return;
    }
    setBusy("create");
    try {
      const created = await createEmbeddedWallet(password);
      setPassword("");
      setPasswordConfirm("");
      setMnemonic(created.mnemonic);
      setStep("backup");
      onNotice({
        tone: "ok",
        text: `Wallet created at ${shortAddress(created.address)}. Save your recovery phrase, then confirm it.`,
      });
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  };

  const confirmBackup = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError(null);
    if (!seedWordsMatch(words, confirmWords)) {
      setError("Those words do not match your recovery phrase. Check the word numbers and try again.");
      return;
    }
    setBusy("confirm");
    try {
      await markEmbeddedWalletBackedUp();
      onNotice({
        tone: "ok",
        text: "Wallet created and backed up. You can now verify it for testnet trading.",
      });
      onClose();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog
      open={open}
      label="Create a Klurien Wallet"
      className="wallet-dialog"
      onClose={handleClose}
    >
      <DialogHeader
        kicker="CREATE WALLET"
        title={
          step === "password"
            ? "Set a wallet password"
            : step === "backup"
              ? "Save your recovery phrase"
              : "Confirm your backup"
        }
        onClose={handleClose}
        closeLabel="Close create wallet"
      />
      <div className="kw-dialog-body">
        <ol className="kw-dialog-steps" aria-label="Wallet creation progress">
          <li className={step === "password" ? "is-active" : "is-done"}>1 · Password</li>
          <li className={step === "backup" ? "is-active" : step === "confirm" ? "is-done" : ""}>
            2 · Back up
          </li>
          <li className={step === "confirm" ? "is-active" : ""}>3 · Confirm</li>
        </ol>

        {step === "password" ? (
          <form className="kw-form" onSubmit={submitPassword}>
            <p className="kw-dialog-lead">
              Klurien generates a new EVM wallet inside this browser. Your password encrypts it
              locally; it is never sent to Klurien servers and cannot be reset by Klurien.
            </p>
            <label className="kw-field">
              <span>Wallet password · minimum {MIN_PASSWORD_LENGTH} characters</span>
              <input
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete="new-password"
                minLength={MIN_PASSWORD_LENGTH}
                maxLength={200}
                required
                disabled={Boolean(busy)}
              />
            </label>
            <label className="kw-field">
              <span>Confirm wallet password</span>
              <input
                type="password"
                value={passwordConfirm}
                onChange={(event) => setPasswordConfirm(event.target.value)}
                autoComplete="new-password"
                minLength={MIN_PASSWORD_LENGTH}
                maxLength={200}
                required
                disabled={Boolean(busy)}
              />
            </label>
            {error ? (
              <div className="kw-alert kw-alert-error" role="alert">
                <span>{error}</span>
              </div>
            ) : null}
            <button
              type="submit"
              className="kw-btn kw-btn-primary kw-btn-block"
              disabled={Boolean(busy)}
            >
              {busy === "create" ? "Encrypting in your browser…" : "Create encrypted wallet"}
            </button>
            <p className="kw-dialog-fine">
              Encryption: AES-256-GCM with a key derived from your password using PBKDF2-SHA-256
              (600,000 iterations) and a random salt, stored in this browser&apos;s IndexedDB.
            </p>
          </form>
        ) : null}

        {step === "backup" ? (
          <div className="kw-form">
            <div className="kw-warning-box">
              <b>Write these 12 words down in order and keep them offline.</b>
              <span>
                Anyone with this recovery phrase controls the wallet. Never share it, type it into
                a chat, or store it in a screenshot. Klurien cannot recover it for you.
              </span>
            </div>
            <SeedPhraseGrid words={words} />
            <label className="kw-check">
              <input
                type="checkbox"
                onChange={(event) => {
                  if (event.target.checked) setStep("confirm");
                }}
              />
              <span>I wrote down my recovery phrase and stored it somewhere safe.</span>
            </label>
            <p className="kw-dialog-fine">
              Next you will confirm three words from the phrase. You can close this window and
              finish the backup later from your wallet card, but you will need the phrase to
              recover the wallet if this browser is cleared.
            </p>
          </div>
        ) : null}

        {step === "confirm" ? (
          <form className="kw-form" onSubmit={confirmBackup}>
            <p className="kw-dialog-lead">
              Enter words #3, #7 and #11 from your recovery phrase to confirm your backup.
            </p>
            <SeedWordConfirm
              values={confirmWords}
              onChange={setConfirmWords}
              disabled={Boolean(busy)}
            />
            {error ? (
              <div className="kw-alert kw-alert-error" role="alert">
                <span>{error}</span>
              </div>
            ) : null}
            <div className="kw-dialog-actions">
              <button
                type="button"
                className="kw-btn kw-btn-ghost"
                onClick={() => {
                  setError(null);
                  setConfirmWords(["", "", ""]);
                  setStep("backup");
                }}
                disabled={Boolean(busy)}
              >
                Show phrase again
              </button>
              <button type="submit" className="kw-btn kw-btn-primary" disabled={Boolean(busy)}>
                {busy === "confirm" ? "Confirming…" : "Confirm backup & finish"}
              </button>
            </div>
          </form>
        ) : null}
      </div>
    </Dialog>
  );
}

/* --------------------------------------------------------- import dialog */

function ImportWalletDialog({
  open,
  hasExistingVault,
  onClose,
  onNotice,
}: {
  open: boolean;
  hasExistingVault: boolean;
  onClose: () => void;
  onNotice: (notice: Notice) => void;
}) {
  const [kind, setKind] = useState<ImportKind>("mnemonic");
  const [value, setValue] = useState("");
  const [password, setPassword] = useState("");
  const [passwordConfirm, setPasswordConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const handleClose = () => {
    if (busy) return;
    onClose();
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError(null);
    if (!value.trim()) {
      setError(kind === "mnemonic" ? "Enter your recovery phrase." : "Enter your private key.");
      return;
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      setError(`Use a wallet password with at least ${MIN_PASSWORD_LENGTH} characters.`);
      return;
    }
    if (password !== passwordConfirm) {
      setError("The two passwords do not match.");
      return;
    }
    setBusy(true);
    try {
      const imported = await importEmbeddedWallet({
        kind,
        value,
        password,
        replaceExisting: hasExistingVault,
      });
      setValue("");
      setPassword("");
      setPasswordConfirm("");
      onNotice({
        tone: "ok",
        text: `Imported ${shortAddress(imported.address)}. Guard your recovery material: Klurien cannot recover it for you.`,
      });
      onClose();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      label="Import a wallet into Klurien"
      className="wallet-dialog"
      onClose={handleClose}
    >
      <DialogHeader
        kicker="IMPORT WALLET"
        title={hasExistingVault ? "Restore or replace wallet" : "Import an existing wallet"}
        onClose={handleClose}
        closeLabel="Close import wallet"
      />
      <div className="kw-dialog-body">
        <p className="kw-dialog-lead">
          Bring an existing EVM wallet into this browser. The recovery phrase or private key is
          encrypted locally before storage and is never sent to Klurien servers.
        </p>

        {hasExistingVault ? (
          <div className="kw-warning-box">
            <b>This replaces the locked wallet in this browser.</b>
            <span>
              Importing a different wallet overwrites the old encrypted vault here. Make sure you
              have the old wallet&apos;s recovery phrase or private key backed up first.
            </span>
          </div>
        ) : null}

        <div className="kw-segment" role="tablist" aria-label="Import type">
          <button
            type="button"
            role="tab"
            aria-selected={kind === "mnemonic"}
            className={kind === "mnemonic" ? "is-active" : ""}
            onClick={() => {
              setKind("mnemonic");
              setValue("");
              setError(null);
            }}
            disabled={busy}
          >
            Recovery phrase
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={kind === "privateKey"}
            className={kind === "privateKey" ? "is-active" : ""}
            onClick={() => {
              setKind("privateKey");
              setValue("");
              setError(null);
            }}
            disabled={busy}
          >
            Private key
          </button>
        </div>

        <form className="kw-form" onSubmit={submit}>
          <label className="kw-field">
            <span>
              {kind === "mnemonic"
                ? "Recovery phrase · 12 to 24 words, separated by spaces"
                : "Private key · 64 hexadecimal characters"}
            </span>
            <textarea
              value={value}
              onChange={(event) => setValue(event.target.value)}
              rows={kind === "mnemonic" ? 3 : 2}
              className="kw-secret-input"
              placeholder={
                kind === "mnemonic"
                  ? "word one two three …"
                  : "0x… (with or without 0x prefix)"
              }
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              data-1p-ignore="true"
              data-lpignore="true"
              disabled={busy}
              required
            />
          </label>
          <label className="kw-field">
            <span>New wallet password · minimum {MIN_PASSWORD_LENGTH} characters</span>
            <input
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="new-password"
              minLength={MIN_PASSWORD_LENGTH}
              maxLength={200}
              disabled={busy}
              required
            />
          </label>
          <label className="kw-field">
            <span>Confirm wallet password</span>
            <input
              type="password"
              value={passwordConfirm}
              onChange={(event) => setPasswordConfirm(event.target.value)}
              autoComplete="new-password"
              minLength={MIN_PASSWORD_LENGTH}
              maxLength={200}
              disabled={busy}
              required
            />
          </label>
          {error ? (
            <div className="kw-alert kw-alert-error" role="alert">
              <span>{error}</span>
            </div>
          ) : null}
          <button type="submit" className="kw-btn kw-btn-primary kw-btn-block" disabled={busy}>
            {busy ? "Encrypting in your browser…" : "Import & encrypt wallet"}
          </button>
          <p className="kw-dialog-fine">
            Only import a wallet you own. Klurien support will never ask for a recovery phrase or
            private key. This field stays in this browser tab and is never logged or transmitted.
          </p>
        </form>
      </div>
    </Dialog>
  );
}

/* --------------------------------------------------------- backup dialogs */

function BackupDialog({
  open,
  wasBackedUp,
  onClose,
  onNotice,
}: {
  open: boolean;
  wasBackedUp: boolean;
  onClose: () => void;
  onNotice: (notice: Notice) => void;
}) {
  const [step, setStep] = useState<"auth" | "show" | "confirm">("auth");
  const [password, setPassword] = useState("");
  const [words, setWords] = useState<string[]>([]);
  const [confirmWords, setConfirmWords] = useState(["", "", ""]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const handleClose = () => {
    if (busy) return;
    onClose();
  };

  const submitPassword = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      const revealed = await revealEmbeddedRecoveryPhrase(password);
      setPassword("");
      setWords(revealed.words);
      setStep("show");
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const confirmBackup = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError(null);
    if (!seedWordsMatch(words, confirmWords)) {
      setError("Those words do not match your recovery phrase. Check the word numbers and try again.");
      return;
    }
    setBusy(true);
    try {
      await markEmbeddedWalletBackedUp();
      onNotice({ tone: "ok", text: "Recovery phrase backed up and confirmed." });
      onClose();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      label="Back up your Klurien Wallet"
      className="wallet-dialog"
      onClose={handleClose}
    >
      <DialogHeader
        kicker="BACKUP"
        title={
          step === "auth"
            ? "Reveal recovery phrase"
            : step === "show"
              ? "Your recovery phrase"
              : "Confirm your backup"
        }
        onClose={handleClose}
        closeLabel="Close backup"
      />
      <div className="kw-dialog-body">
        {step === "auth" ? (
          <form className="kw-form" onSubmit={submitPassword}>
            <p className="kw-dialog-lead">
              Re-enter your wallet password to reveal your recovery phrase. Make sure nobody can see
              your screen. Klurien never sends this password anywhere.
            </p>
            <label className="kw-field">
              <span>Wallet password</span>
              <input
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete="current-password"
                maxLength={200}
                disabled={busy}
                required
              />
            </label>
            {error ? (
              <div className="kw-alert kw-alert-error" role="alert">
                <span>{error}</span>
              </div>
            ) : null}
            <button type="submit" className="kw-btn kw-btn-primary kw-btn-block" disabled={busy}>
              {busy ? "Checking password…" : "Reveal recovery phrase"}
            </button>
          </form>
        ) : null}

        {step === "show" ? (
          <div className="kw-form">
            <div className="kw-warning-box">
              <b>Keep these words offline and private.</b>
              <span>
                Anyone who sees them can control this wallet. Klurien cannot recover them if you
                lose them.
              </span>
            </div>
            <SeedPhraseGrid words={words} />
            {wasBackedUp ? (
              <button type="button" className="kw-btn kw-btn-primary kw-btn-block" onClick={onClose}>
                Done
              </button>
            ) : (
              <button
                type="button"
                className="kw-btn kw-btn-primary kw-btn-block"
                onClick={() => {
                  setError(null);
                  setStep("confirm");
                }}
              >
                I saved these words · continue
              </button>
            )}
          </div>
        ) : null}

        {step === "confirm" ? (
          <form className="kw-form" onSubmit={confirmBackup}>
            <p className="kw-dialog-lead">
              Enter words #3, #7 and #11 from your recovery phrase to confirm your backup.
            </p>
            <SeedWordConfirm values={confirmWords} onChange={setConfirmWords} disabled={busy} />
            {error ? (
              <div className="kw-alert kw-alert-error" role="alert">
                <span>{error}</span>
              </div>
            ) : null}
            <div className="kw-dialog-actions">
              <button
                type="button"
                className="kw-btn kw-btn-ghost"
                onClick={() => {
                  setError(null);
                  setConfirmWords(["", "", ""]);
                  setStep("show");
                }}
                disabled={busy}
              >
                Show phrase again
              </button>
              <button type="submit" className="kw-btn kw-btn-primary" disabled={busy}>
                {busy ? "Confirming…" : "Confirm backup"}
              </button>
            </div>
          </form>
        ) : null}
      </div>
    </Dialog>
  );
}

/* ------------------------------------------------------------- settings */

function SettingsDialog({
  open,
  wallet,
  onClose,
  onNotice,
  onRequestReset,
}: {
  open: boolean;
  wallet: EmbeddedWalletSnapshot;
  onClose: () => void;
  onNotice: (notice: Notice) => void;
  onRequestReset: () => void;
}) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newPasswordConfirm, setNewPasswordConfirm] = useState("");
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [passwordBusy, setPasswordBusy] = useState(false);

  const [exportPassword, setExportPassword] = useState("");
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportBusy, setExportBusy] = useState(false);
  const [exported, setExported] = useState<{ key: string; address: string } | null>(null);
  const [exportCopied, setExportCopied] = useState(false);

  const autoLockOptions = useMemo(() => {
    const set = new Set<number>(AUTO_LOCK_OPTIONS);
    set.add(wallet.autoLockMinutes);
    return Array.from(set).sort((a, b) => a - b);
  }, [wallet.autoLockMinutes]);

  const submitPasswordChange = async (event: FormEvent) => {
    event.preventDefault();
    if (passwordBusy) return;
    setPasswordError(null);
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      setPasswordError(`Use a new wallet password with at least ${MIN_PASSWORD_LENGTH} characters.`);
      return;
    }
    if (newPassword !== newPasswordConfirm) {
      setPasswordError("The two new passwords do not match.");
      return;
    }
    if (newPassword === currentPassword) {
      setPasswordError("Choose a new password that differs from the current one.");
      return;
    }
    setPasswordBusy(true);
    try {
      await changeEmbeddedPassword(currentPassword, newPassword);
      setCurrentPassword("");
      setNewPassword("");
      setNewPasswordConfirm("");
      onNotice({ tone: "ok", text: "Wallet password changed. The encrypted vault was re-keyed locally." });
    } catch (caught) {
      setPasswordError(errorMessage(caught));
    } finally {
      setPasswordBusy(false);
    }
  };

  const submitExport = async (event: FormEvent) => {
    event.preventDefault();
    if (exportBusy) return;
    setExportError(null);
    setExported(null);
    setExportCopied(false);
    setExportBusy(true);
    try {
      const result = await revealEmbeddedPrivateKey(exportPassword);
      setExported({ key: result.privateKey, address: result.address });
      setExportPassword("");
    } catch (caught) {
      setExportError(errorMessage(caught));
    } finally {
      setExportBusy(false);
    }
  };

  const copyExported = async () => {
    if (!exported) return;
    try {
      await navigator.clipboard.writeText(exported.key);
      setExportCopied(true);
      window.setTimeout(() => setExportCopied(false), 1800);
    } catch {
      setExportError("Clipboard unavailable. Select the key and copy it manually.");
    }
  };

  return (
    <Dialog
      open={open}
      label="Klurien Wallet settings"
      className="wallet-dialog"
      onClose={onClose}
    >
      <DialogHeader
        kicker="SETTINGS"
        title="Klurien Wallet settings"
        onClose={onClose}
        closeLabel="Close wallet settings"
      />
      <div className="kw-dialog-body">
        <section className="kw-settings-section">
          <h4>Auto-lock</h4>
          <p>Lock the wallet after this much inactivity. Reloading the page always locks it.</p>
          <select
            className="kw-select"
            aria-label="Auto-lock timeout"
            value={wallet.autoLockMinutes}
            onChange={(event) => {
              try {
                setEmbeddedAutoLock(Number(event.target.value));
              } catch (caught) {
                onNotice({ tone: "error", text: errorMessage(caught) });
              }
            }}
          >
            {autoLockOptions.map((minutes) => (
              <option key={minutes} value={minutes}>
                {minutes} minutes
              </option>
            ))}
          </select>
        </section>

        <section className="kw-settings-section">
          <h4>Change wallet password</h4>
          <form className="kw-form" onSubmit={submitPasswordChange}>
            <label className="kw-field">
              <span>Current password</span>
              <input
                type="password"
                value={currentPassword}
                onChange={(event) => setCurrentPassword(event.target.value)}
                autoComplete="current-password"
                maxLength={200}
                disabled={passwordBusy}
                required
              />
            </label>
            <div className="kw-field-pair">
              <label className="kw-field">
                <span>New password</span>
                <input
                  type="password"
                  value={newPassword}
                  onChange={(event) => setNewPassword(event.target.value)}
                  autoComplete="new-password"
                  minLength={MIN_PASSWORD_LENGTH}
                  maxLength={200}
                  disabled={passwordBusy}
                  required
                />
              </label>
              <label className="kw-field">
                <span>Confirm new password</span>
                <input
                  type="password"
                  value={newPasswordConfirm}
                  onChange={(event) => setNewPasswordConfirm(event.target.value)}
                  autoComplete="new-password"
                  minLength={MIN_PASSWORD_LENGTH}
                  maxLength={200}
                  disabled={passwordBusy}
                  required
                />
              </label>
            </div>
            {passwordError ? (
              <div className="kw-alert kw-alert-error" role="alert">
                <span>{passwordError}</span>
              </div>
            ) : null}
            <button type="submit" className="kw-btn" disabled={passwordBusy}>
              {passwordBusy ? "Re-keying vault…" : "Change password"}
            </button>
          </form>
        </section>

        <section className="kw-settings-section">
          <h4>Export private key</h4>
          <p>
            Exports the key for the active account ({shortAddress(wallet.activeAddress ?? "")}).
            Anyone with this key controls the wallet. Only reveal it in private and never share it.
          </p>
          <form className="kw-form" onSubmit={submitExport}>
            <label className="kw-field">
              <span>Wallet password</span>
              <input
                type="password"
                value={exportPassword}
                onChange={(event) => setExportPassword(event.target.value)}
                autoComplete="current-password"
                maxLength={200}
                disabled={exportBusy}
                required
              />
            </label>
            {exportError ? (
              <div className="kw-alert kw-alert-error" role="alert">
                <span>{exportError}</span>
              </div>
            ) : null}
            {exported ? (
              <div className="kw-export-box" role="status">
                <span>Private key · {exported.address}</span>
                <code>{exported.key}</code>
                <div className="kw-dialog-actions">
                  <button type="button" className="kw-btn kw-btn-ghost" onClick={() => void copyExported()}>
                    {exportCopied ? "Copied" : "Copy key"}
                  </button>
                  <button
                    type="button"
                    className="kw-btn kw-btn-ghost"
                    onClick={() => {
                      setExported(null);
                      setExportError(null);
                      setExportCopied(false);
                    }}
                  >
                    Hide key
                  </button>
                </div>
              </div>
            ) : (
              <button type="submit" className="kw-btn kw-btn-danger-outline" disabled={exportBusy}>
                {exportBusy ? "Checking password…" : "Reveal private key"}
              </button>
            )}
          </form>
        </section>

        <section className="kw-settings-section kw-settings-danger">
          <h4>Reset wallet in this browser</h4>
          <p>
            Removes the encrypted vault from this browser and signs out the local wallet. Funds
            stay onchain; without your recovery phrase or private key they cannot be recovered
            here.
          </p>
          <button type="button" className="kw-btn kw-btn-danger-outline" onClick={onRequestReset}>
            Reset wallet…
          </button>
        </section>
      </div>
    </Dialog>
  );
}

function ResetWalletDialog({
  open,
  onClose,
  onNotice,
}: {
  open: boolean;
  onClose: () => void;
  onNotice: (notice: Notice) => void;
}) {
  const [password, setPassword] = useState("");
  const [confirmText, setConfirmText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError(null);
    if (confirmText.trim().toUpperCase() !== "RESET") {
      setError("Type RESET to confirm removing the wallet from this browser.");
      return;
    }
    setBusy(true);
    try {
      await resetEmbeddedWallet(password);
      setPassword("");
      setConfirmText("");
      onNotice({
        tone: "ok",
        text: "Klurien Wallet was removed from this browser. On-chain funds are unchanged.",
      });
      onClose();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      label="Reset Klurien Wallet in this browser"
      className="wallet-dialog"
      onClose={busy ? () => undefined : onClose}
    >
      <DialogHeader
        kicker="RESET WALLET"
        title="Remove this browser wallet?"
        onClose={busy ? () => undefined : onClose}
        closeLabel="Close reset wallet"
      />
      <div className="kw-dialog-body">
        <div className="kw-warning-box kw-warning-danger">
          <b>This cannot be undone without your backup.</b>
          <span>
            The encrypted vault is deleted from this browser. No funds move onchain. If you do not
            have the recovery phrase or private key, you will permanently lose access to the wallet.
          </span>
        </div>
        <form className="kw-form" onSubmit={submit}>
          <label className="kw-field">
            <span>Wallet password</span>
            <input
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="current-password"
              maxLength={200}
              disabled={busy}
              required
            />
          </label>
          <label className="kw-field">
            <span>Type RESET to confirm</span>
            <input
              value={confirmText}
              onChange={(event) => setConfirmText(event.target.value)}
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              placeholder="RESET"
              disabled={busy}
              required
            />
          </label>
          {error ? (
            <div className="kw-alert kw-alert-error" role="alert">
              <span>{error}</span>
            </div>
          ) : null}
          <div className="kw-dialog-actions">
            <button type="button" className="kw-btn kw-btn-ghost" onClick={onClose} disabled={busy}>
              Cancel
            </button>
            <button
              type="submit"
              className="kw-btn kw-btn-danger"
              disabled={busy || confirmText.trim().toUpperCase() !== "RESET" || !password}
            >
              {busy ? "Removing…" : "Reset wallet in this browser"}
            </button>
          </div>
        </form>
      </div>
    </Dialog>
  );
}

/* ------------------------------------------------------- unlocked dashboard */

interface BalanceState {
  key: string;
  state: "ok" | "error";
  amount?: bigint;
  error?: string | null;
}

function UnlockedDashboard({
  wallet,
  signedIn,
  onRequestSignIn,
  linkedWallets,
  onLinkWallet,
  onAddressChange,
  onOpenOnchain,
  onOpenDeposit,
  setNotice,
}: {
  wallet: EmbeddedWalletSnapshot;
  signedIn: boolean;
  onRequestSignIn: () => void;
  linkedWallets: WalletLink[];
  onLinkWallet: (label: string | null) => Promise<string>;
  onAddressChange: (address: string) => void;
  onOpenOnchain: () => void;
  onOpenDeposit: () => void;
  setNotice: (notice: Notice | null) => void;
}) {
  const activeAddress = wallet.activeAddress;
  const activeChain = chainFor(wallet.chainId);
  const linked = activeAddress
    ? linkedWallets.find((item) => sameAddress(item.address, activeAddress)) ?? null
    : null;

  const [backupOpen, setBackupOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const [accountBusy, setAccountBusy] = useState<string | null>(null);
  const [linkLabel, setLinkLabel] = useState("");
  const [linkBusy, setLinkBusy] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [balance, setBalance] = useState<BalanceState | null>(null);
  const [balanceRetry, setBalanceRetry] = useState(0);

  // Keep the rest of Wallet Center (Deposit, On-chain, account inspector)
  // pointed at the active self-custody account.
  useEffect(() => {
    if (activeAddress) onAddressChange(activeAddress);
  }, [activeAddress, onAddressChange]);

  const balanceKey = activeAddress ? `${wallet.chainId}:${activeAddress}` : "";
  const currentBalance = balance && balance.key === balanceKey ? balance : null;

  useEffect(() => {
    if (!activeAddress) return;
    const controller = new AbortController();
    const key = `${wallet.chainId}:${activeAddress}`;
    let active = true;
    const load = async () => {
      try {
        const response = await fetch(activeChain.rpc, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "eth_getBalance",
            params: [activeAddress, "latest"],
          }),
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`${activeChain.label} RPC returned HTTP ${response.status}.`);
        const payload = (await response.json()) as {
          result?: unknown;
          error?: { message?: unknown };
        };
        if (payload.error) {
          throw new Error(
            typeof payload.error.message === "string"
              ? payload.error.message
              : `${activeChain.label} RPC returned an error.`,
          );
        }
        if (typeof payload.result !== "string" || !/^0x[0-9a-fA-F]+$/.test(payload.result)) {
          throw new Error(`${activeChain.label} RPC returned an unreadable native balance.`);
        }
        if (active) {
          setBalance({ key, state: "ok", amount: BigInt(payload.result), error: null });
        }
      } catch (caught) {
        if (!active || (caught instanceof DOMException && caught.name === "AbortError")) return;
        setBalance({
          key,
          state: "error",
          error: errorMessage(caught),
        });
      }
    };
    void load();
    return () => {
      active = false;
      controller.abort();
    };
  }, [activeAddress, wallet.chainId, activeChain.label, activeChain.rpc, balanceRetry]);

  if (!wallet.vault || !activeAddress) return null;

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      window.setTimeout(() => setCopied((previous) => (previous === key ? null : previous)), 1800);
    } catch {
      setNotice({
        tone: "error",
        text: "Clipboard unavailable. Select the address and copy it manually.",
      });
    }
  };

  const switchAccount = async (accountId: string) => {
    if (accountBusy) return;
    setAccountBusy("switch");
    setLinkError(null);
    try {
      await switchEmbeddedAccount(accountId);
      const next = wallet.accounts.find((account) => account.id === accountId);
      if (next) setNotice({ tone: "ok", text: `Active account switched to ${next.name}.` });
    } catch (caught) {
      setNotice({ tone: "error", text: errorMessage(caught) });
    } finally {
      setAccountBusy(null);
    }
  };

  const addAccount = async () => {
    if (accountBusy) return;
    setAccountBusy("add");
    setLinkError(null);
    try {
      const added = await addEmbeddedAccount();
      setNotice({
        tone: "ok",
        text: `${added.name} added and selected · ${shortAddress(added.address)}. Link it before trading.`,
      });
    } catch (caught) {
      setNotice({ tone: "error", text: errorMessage(caught) });
    } finally {
      setAccountBusy(null);
    }
  };

  const verifyWallet = async () => {
    if (linkBusy) return;
    if (!signedIn) {
      onRequestSignIn();
      return;
    }
    setLinkBusy(true);
    setLinkError(null);
    try {
      const message = await onLinkWallet(linkLabel.trim() || null);
      setLinkLabel("");
      setNotice({ tone: "ok", text: message });
    } catch (caught) {
      setLinkError(errorMessage(caught));
    } finally {
      setLinkBusy(false);
    }
  };

  const balanceText = !currentBalance
    ? "Reading…"
    : currentBalance.state === "ok" && currentBalance.amount != null
      ? `${formatNativeBalance(currentBalance.amount)} ${activeChain.nativeSymbol}`
      : "Unavailable";

  const backupAction =
    wallet.vault.kind === "mnemonic"
      ? wallet.vault.backedUp
        ? { title: "Backup", note: "Reveal recovery phrase" }
        : { title: "Back up now", note: "Confirm your recovery phrase" }
      : { title: "Export key", note: "Private key backup" };

  return (
    <>
      <section className="kw-account-card" aria-label="Active Klurien Wallet account">
        <div className="kw-account-top">
          <div className="kw-brand">
            <span className="kw-orb" aria-hidden="true">
              K
            </span>
            <span>KLURIEN WALLET</span>
          </div>
          <div className="kw-chips">
            <span className="kw-chip kw-chip-live">Unlocked · local</span>
            <span className="kw-chip">{activeChain.label}</span>
          </div>
        </div>

        <div className="kw-account-main">
          <span className="kw-label">Active account</span>
          <div className="kw-account-controls">
            <select
              className="kw-select kw-account-select"
              aria-label="Active wallet account"
              value={wallet.activeAccountId ?? ""}
              onChange={(event) => void switchAccount(event.target.value)}
              disabled={Boolean(accountBusy)}
            >
              {wallet.accounts.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.name} · {shortAddress(account.address)}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="kw-btn kw-btn-compact"
              onClick={() => void addAccount()}
              disabled={!wallet.canAddAccount || Boolean(accountBusy)}
              title={
                wallet.canAddAccount
                  ? "Derive and switch to the next account from your recovery phrase"
                  : "Imported private-key wallets have a single account"
              }
            >
              {accountBusy === "add" ? "Adding…" : "+ Add account"}
            </button>
          </div>
          <div className="kw-address-row">
            <code className="kw-address">{activeAddress}</code>
            <button
              type="button"
              className="kw-btn kw-btn-compact"
              onClick={() => void copyText("address", activeAddress)}
            >
              {copied === "address" ? "Copied" : "Copy"}
            </button>
          </div>
        </div>

        <div className="kw-balance-row">
          <div className="kw-balance">
            <span>Native balance · {activeChain.label}</span>
            <b>{balanceText}</b>
            {currentBalance?.state === "error" ? (
              <small>
                {currentBalance.error ?? `${activeChain.label} RPC unavailable.`}{" "}
                <button
                  type="button"
                  className="kw-text-btn"
                  onClick={() => setBalanceRetry((value) => value + 1)}
                >
                  Retry
                </button>
              </small>
            ) : (
              <small>Read live from the public {activeChain.label} RPC. Not a Klurien valuation.</small>
            )}
          </div>
          <label className="kw-network">
            <span>Network</span>
            <select
              className="kw-select"
              aria-label="Wallet network"
              value={wallet.chainId}
              onChange={(event) => {
                try {
                  switchEmbeddedChain(Number(event.target.value));
                } catch (caught) {
                  setNotice({ tone: "error", text: errorMessage(caught) });
                }
              }}
            >
              {EMBEDDED_CHAINS.map((chain) => (
                <option key={chain.id} value={chain.id}>
                  {chain.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="kw-account-foot">
          <a
            href={`${activeChain.explorer}/address/${activeAddress}`}
            target="_blank"
            rel="noreferrer noopener"
          >
            View on {activeChain.explorer.replace("https://", "").replace(/\/$/, "")} ↗
          </a>
          <button type="button" className="kw-text-btn" onClick={() => setSettingsOpen(true)}>
            Settings
          </button>
        </div>
      </section>

      {!wallet.vault.backedUp ? (
        <div className="kw-backup-banner" role="status">
          <div>
            <b>Back up your recovery phrase</b>
            <span>
              If this browser is cleared before you save it, this wallet cannot be recovered.
            </span>
          </div>
          <button
            type="button"
            className="kw-btn kw-btn-warn"
            onClick={() => setBackupOpen(true)}
            disabled={wallet.vault.kind !== "mnemonic"}
          >
            Back up now
          </button>
        </div>
      ) : null}

      <div className="kw-quick-grid" aria-label="Wallet shortcuts">
        <button type="button" className="kw-quick" onClick={onOpenDeposit}>
          <span className="kw-quick-icon" aria-hidden="true">
            ↓
          </span>
          <span>
            <b>Deposit</b>
            <small>Address, QR and card/bank buys</small>
          </span>
        </button>
        <button type="button" className="kw-quick" onClick={onOpenOnchain}>
          <span className="kw-quick-icon" aria-hidden="true">
            ◈
          </span>
          <span>
            <b>On-chain</b>
            <small>Live balances and transfers</small>
          </span>
        </button>
        <button
          type="button"
          className={`kw-quick ${!wallet.vault.backedUp ? "is-warn" : ""}`}
          onClick={() => {
            if (wallet.vault?.kind === "mnemonic") setBackupOpen(true);
            else setSettingsOpen(true);
          }}
        >
          <span className="kw-quick-icon" aria-hidden="true">
            ⛨
          </span>
          <span>
            <b>{backupAction.title}</b>
            <small>{backupAction.note}</small>
          </span>
        </button>
        <button
          type="button"
          className="kw-quick"
          onClick={() => {
            lockEmbeddedWalletNow();
          }}
        >
          <span className="kw-quick-icon" aria-hidden="true">
            ⏻
          </span>
          <span>
            <b>Lock wallet</b>
            <small>Clear keys from this tab</small>
          </span>
        </button>
      </div>

      <section className="kw-site-card" aria-label="Verified trading access">
        <div className="kw-site-head">
          <div>
            <b>Trading access</b>
            <span>Verified ownership link for Hyperliquid testnet order intents</span>
          </div>
          {linked ? (
            <span className="kw-chip kw-chip-verified">Verified</span>
          ) : (
            <span className="kw-chip">Not linked</span>
          )}
        </div>

        {linked ? (
          <p className="kw-site-copy">
            This wallet is linked{linked.label ? ` as “${linked.label}”` : ""} and selected for
            signing. In Trading, preview a testnet order and sign it locally with this wallet. Mainnet
            execution stays locked unless an owner authorizes it in Admin Center → Mainnet
            authorization.
          </p>
        ) : !signedIn ? (
          <div className="kw-site-row">
            <p className="kw-site-copy">
              Sign in to verify this wallet with a free single-use signature. Verification does not
              authorize a transaction and costs no gas.
            </p>
            <button type="button" className="kw-btn kw-btn-primary" onClick={onRequestSignIn}>
              Sign in to verify
            </button>
          </div>
        ) : (
          <>
            <p className="kw-site-copy">
              Prove you control this wallet with a free single-use signature (<code>personal_sign</code>
              ). No gas, transfer or order is authorized. Once linked, this wallet signs testnet
              order intents locally in the browser.
            </p>
            <div className="kw-site-row">
              <input
                className="kw-input"
                value={linkLabel}
                onChange={(event) => setLinkLabel(event.target.value)}
                placeholder="Optional label · e.g. Main wallet"
                aria-label="Optional wallet label"
                maxLength={60}
                spellCheck={false}
                disabled={linkBusy}
              />
              <button
                type="button"
                className="kw-btn kw-btn-primary"
                onClick={() => void verifyWallet()}
                disabled={linkBusy}
              >
                {linkBusy ? "Waiting for local signature…" : "Verify & link this wallet"}
              </button>
            </div>
          </>
        )}
        {linkError ? (
          <div className="kw-alert kw-alert-error" role="alert">
            <span>{linkError}</span>
          </div>
        ) : null}
      </section>

      <p className="kw-footnote">
        Browser-local self-custody: encrypted with AES-256-GCM under a PBKDF2-SHA-256 key derived
        from your password. Keys exist in this tab&apos;s memory only while unlocked and auto-lock
        after {wallet.autoLockMinutes} minutes of inactivity; reloading the page locks the wallet.
        Klurien servers never receive your password, recovery phrase or private key, cannot sign
        for you, and cannot recover a lost backup. Token transfers and swaps are not enabled in this
        build.
      </p>

      {backupOpen ? (
        <BackupDialog
          open={backupOpen}
          wasBackedUp={wallet.vault.backedUp}
          onClose={() => setBackupOpen(false)}
          onNotice={setNotice}
        />
      ) : null}
      {settingsOpen ? (
        <SettingsDialog
          open={settingsOpen}
          wallet={wallet}
          onClose={() => setSettingsOpen(false)}
          onNotice={setNotice}
          onRequestReset={() => {
            setSettingsOpen(false);
            setResetOpen(true);
          }}
        />
      ) : null}
      {resetOpen ? (
        <ResetWalletDialog
          open={resetOpen}
          onClose={() => setResetOpen(false)}
          onNotice={setNotice}
        />
      ) : null}
    </>
  );
}

/* -------------------------------------------------------------- main panel */

export default function EmbeddedWalletPanel({
  signedIn,
  onRequestSignIn,
  linkedWallets,
  onLinkWallet,
  onAddressChange,
  onOpenOnchain,
  onOpenDeposit,
  onOpenMyWallet,
}: EmbeddedWalletPanelProps) {
  const wallet = useEmbeddedWallet();
  const [notice, setNotice] = useState<Notice | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [unlockPassword, setUnlockPassword] = useState("");
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const [unlocking, setUnlocking] = useState(false);

  const activeChain = chainFor(wallet.chainId);

  const unlock = async (event: FormEvent) => {
    event.preventDefault();
    if (unlocking) return;
    setUnlockError(null);
    setUnlocking(true);
    try {
      await unlockEmbeddedWallet(unlockPassword);
      setUnlockPassword("");
      setCreateOpen(false);
      setImportOpen(false);
      setNotice(null);
    } catch (caught) {
      setUnlockError(errorMessage(caught));
    } finally {
      setUnlocking(false);
    }
  };

  if (!wallet.ready) {
    return (
      <div className="kw-shell">
        <section className="kw-loading" aria-label="Loading Klurien Wallet">
          <span className="kw-orb" aria-hidden="true">
            K
          </span>
          <b>Reading encrypted wallet vault…</b>
          <small>Checking this browser for an existing Klurien Wallet.</small>
        </section>
      </div>
    );
  }

  const lockedAccount =
    wallet.accounts.find((account) => account.id === wallet.activeAccountId) ?? wallet.accounts[0] ?? null;

  return (
    <div className="kw-shell">
      <NoticeBanner notice={notice} onDismiss={() => setNotice(null)} />

      {wallet.error ? (
        <div className="kw-alert kw-alert-error" role="alert">
          <span>{wallet.error}</span>
        </div>
      ) : null}

      {!wallet.vault ? (
        <>
          <section className="kw-intro" aria-label="Create or import a Klurien Wallet">
            <div className="kw-intro-copy">
              <span className="kw-eyebrow">SELF-CUSTODY · CREATED IN THIS BROWSER</span>
              <h3>Create a wallet right here.</h3>
              <p>
                Generate a fresh EVM wallet in seconds, or import one you already own. It works
                across Ethereum, Base, Optimism and Polygon for portfolio reads, ownership proofs
                and Hyperliquid testnet trading — without installing an extension.
              </p>
              <div className="kw-actions">
                <button
                  type="button"
                  className="kw-btn kw-btn-primary"
                  onClick={() => {
                    setNotice(null);
                    setCreateOpen(true);
                  }}
                >
                  Create new wallet
                </button>
                <button
                  type="button"
                  className="kw-btn"
                  onClick={() => {
                    setNotice(null);
                    setImportOpen(true);
                  }}
                >
                  Import wallet
                </button>
                <button type="button" className="kw-btn kw-btn-ghost" onClick={onOpenMyWallet}>
                  Link external wallet
                </button>
              </div>
              <div className="kw-trust-row" aria-label="Wallet security properties">
                <span>Encrypted in this browser</span>
                <span>Password protected</span>
                <span>Auto-lock</span>
                <span>No server-side keys</span>
              </div>
            </div>
            <div className="kw-preview" aria-hidden="true">
              <div className="kw-preview-card">
                <div className="kw-preview-top">
                  <span className="kw-orb">K</span>
                  <span>KLURIEN WALLET</span>
                </div>
                <b>Self-custody EVM wallet</b>
                <div className="kw-preview-lines">
                  <i />
                  <i />
                  <i />
                </div>
                <small>AES-256-GCM vault · local to this browser</small>
              </div>
            </div>
          </section>

          <div className="kw-steps">
            <div>
              <b>1 · Create or import</b>
              <span>Generate a 12-word recovery phrase or bring an existing EVM wallet.</span>
            </div>
            <div>
              <b>2 · Back up & protect</b>
              <span>Confirm your phrase and encrypt the vault with a password only you know.</span>
            </div>
            <div>
              <b>3 · Verify & sign</b>
              <span>Link ownership and sign Hyperliquid testnet orders locally in Trading.</span>
            </div>
          </div>
        </>
      ) : !wallet.unlocked ? (
        <section className="kw-locked" aria-label="Unlock Klurien Wallet">
          <div className="kw-brand">
            <span className="kw-orb" aria-hidden="true">
              K
            </span>
            <span>KLURIEN WALLET</span>
          </div>
          <span className="kw-chip kw-chip-live">Locked</span>
          <h3>Welcome back</h3>
          <p className="kw-locked-lead">
            Unlock your browser wallet with its password to view accounts, sign and verify.
          </p>
          <div className="kw-locked-account">
            <span>{lockedAccount?.name ?? "Account 1"}</span>
            <code>{wallet.activeAddress ?? "No account address"}</code>
            <small>
              {activeChain.label} · auto-locks after {wallet.autoLockMinutes} min idle · reloading
              always locks
            </small>
          </div>
          <form className="kw-form" onSubmit={unlock}>
            <label className="kw-field">
              <span>Wallet password</span>
              <input
                type="password"
                value={unlockPassword}
                onChange={(event) => setUnlockPassword(event.target.value)}
                autoComplete="current-password"
                maxLength={200}
                disabled={unlocking}
                required
              />
            </label>
            {unlockError ? (
              <div className="kw-alert kw-alert-error" role="alert">
                <span>{unlockError}</span>
              </div>
            ) : null}
            <button
              type="submit"
              className="kw-btn kw-btn-primary kw-btn-block"
              disabled={unlocking || !unlockPassword}
            >
              {unlocking ? "Unlocking…" : "Unlock wallet"}
            </button>
          </form>
          <div className="kw-locked-help">
            <b>Forgot password?</b>
            <p>
              Klurien cannot reset it. If you saved your recovery phrase or private key, you can
              restore this wallet in the browser. That replaces the locked vault here.
            </p>
            <button
              type="button"
              className="kw-btn kw-btn-ghost"
              onClick={() => {
                setUnlockError(null);
                setImportOpen(true);
              }}
            >
              Restore with recovery phrase
            </button>
          </div>
        </section>
      ) : (
        <UnlockedDashboard
          wallet={wallet}
          signedIn={signedIn}
          onRequestSignIn={onRequestSignIn}
          linkedWallets={linkedWallets}
          onLinkWallet={onLinkWallet}
          onAddressChange={onAddressChange}
          onOpenOnchain={onOpenOnchain}
          onOpenDeposit={onOpenDeposit}
          setNotice={setNotice}
        />
      )}

      {createOpen && (wallet.unlocked || !wallet.vault) ? (
        <CreateWalletDialog
          open={createOpen}
          onClose={() => setCreateOpen(false)}
          onNotice={setNotice}
        />
      ) : null}
      {importOpen ? (
        <ImportWalletDialog
          open={importOpen}
          hasExistingVault={Boolean(wallet.vault)}
          onClose={() => setImportOpen(false)}
          onNotice={setNotice}
        />
      ) : null}
    </div>
  );
}
