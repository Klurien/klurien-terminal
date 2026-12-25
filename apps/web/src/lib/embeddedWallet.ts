"use client";

/**
 * Klurien Wallet: an optional, browser-local self-custody EVM wallet.
 *
 * Secrets are generated or imported only in the browser, encrypted with
 * AES-256-GCM under a key derived from the user's wallet password (PBKDF2 +
 * random salt), and saved in this browser's IndexedDB. Passwords, recovery
 * phrases and private keys are never sent to Klurien servers. The unlocked
 * vault lives in page memory only and locks on reload, manually, or after the
 * configured idle timeout.
 *
 * The EIP-1193-compatible provider signs EIP-191 messages and EIP-712 typed
 * data locally (enough for wallet ownership proofs and Hyperliquid testnet
 * order intents). It deliberately rejects transfer signing.
 */

import { useEffect, useSyncExternalStore } from "react";
import type { LocalAccount } from "viem/accounts";

import type { Eip1193Provider, WalletAddress } from "./wallet";

export interface EmbeddedChain {
  id: number;
  label: string;
  nativeSymbol: string;
  rpc: string;
  explorer: string;
}

export const EMBEDDED_CHAINS: readonly EmbeddedChain[] = [
  {
    id: 1,
    label: "Ethereum",
    nativeSymbol: "ETH",
    rpc: "https://ethereum-rpc.publicnode.com",
    explorer: "https://etherscan.io",
  },
  {
    id: 8453,
    label: "Base",
    nativeSymbol: "ETH",
    rpc: "https://mainnet.base.org",
    explorer: "https://basescan.org",
  },
  {
    id: 10,
    label: "Optimism",
    nativeSymbol: "ETH",
    rpc: "https://mainnet.optimism.io",
    explorer: "https://optimistic.etherscan.io",
  },
  {
    id: 137,
    label: "Polygon",
    nativeSymbol: "POL",
    rpc: "https://polygon-rpc.com",
    explorer: "https://polygonscan.com",
  },
] as const;

export const AUTO_LOCK_OPTIONS = [5, 15, 30, 60] as const;

export interface EmbeddedAccount {
  id: string;
  name: string;
  index: number;
  address: WalletAddress;
}

export interface EmbeddedVaultMeta {
  version: 1;
  createdAt: string;
  updatedAt: string;
  kind: "mnemonic" | "privateKey";
  source: "created" | "imported";
  backedUp: boolean;
  accounts: EmbeddedAccount[];
  activeAccountId: string;
}

export interface EmbeddedWalletSnapshot {
  ready: boolean;
  vault: EmbeddedVaultMeta | null;
  unlocked: boolean;
  accounts: EmbeddedAccount[];
  activeAccountId: string | null;
  activeAddress: WalletAddress | null;
  chainId: number;
  autoLockMinutes: number;
  canAddAccount: boolean;
  error: string | null;
}

interface AccountSecretMeta {
  id: string;
  name: string;
  index: number;
}

interface VaultSecret {
  version: 1;
  kind: "mnemonic" | "privateKey";
  secret: string;
  accounts: AccountSecretMeta[];
  activeAccountId: string;
  backedUp: boolean;
  source: "created" | "imported";
}

interface StoredVaultRecord {
  id: "primary";
  version: 1;
  kdf: "PBKDF2-SHA-256";
  iterations: number;
  salt: string;
  iv: string;
  ciphertext: string;
  meta: EmbeddedVaultMeta;
}

interface ActiveSession {
  key: CryptoKey;
  record: StoredVaultRecord;
  secret: VaultSecret;
  accounts: EmbeddedAccount[];
  activeAccount: EmbeddedAccount;
}

const DB_NAME = "klurien-wallet-vault";
const DB_VERSION = 1;
const STORE_NAME = "vault";
const RECORD_KEY = "primary";
const KDF_ITERATIONS = 600_000;
const AUTO_LOCK_KEY = "klurien.walletAutoLock.v1";
const CHAIN_KEY = "klurien.walletChain.v1";
const WALLET_SOURCE_KEY = "klurien.walletSource.v1";
const AAD = new TextEncoder().encode("klurien.wallet.v1");
const MIN_PASSWORD_LENGTH = 8;
const DEFAULT_AUTO_LOCK_MINUTES = 15;

const INITIAL_SNAPSHOT: EmbeddedWalletSnapshot = {
  ready: false,
  vault: null,
  unlocked: false,
  accounts: [],
  activeAccountId: null,
  activeAddress: null,
  chainId: 1,
  autoLockMinutes: DEFAULT_AUTO_LOCK_MINUTES,
  canAddAccount: false,
  error: null,
};

let snapshot: EmbeddedWalletSnapshot = INITIAL_SNAPSHOT;
let initialized = false;
let initPromise: Promise<void> | null = null;
let initError: string | null = null;
let vaultRecord: StoredVaultRecord | null = null;
let session: ActiveSession | null = null;
let chainId = 1;
let autoLockMinutes: number = DEFAULT_AUTO_LOCK_MINUTES;
let autoLockTimer: number | null = null;
let lastActivityAt = Date.now();
let listenersAttached = false;
const listeners = new Set<() => void>();

let viemAccountsPromise: Promise<typeof import("viem/accounts")> | null = null;
let bip39Promise: Promise<typeof import("@scure/bip39")> | null = null;

function viemAccounts(): Promise<typeof import("viem/accounts")> {
  if (!viemAccountsPromise) viemAccountsPromise = import("viem/accounts");
  return viemAccountsPromise;
}

function bip39(): Promise<typeof import("@scure/bip39")> {
  if (!bip39Promise) bip39Promise = import("@scure/bip39");
  return bip39Promise;
}

function emit(): void {
  for (const listener of listeners) listener();
}

function rebuildSnapshot(): void {
  const meta = vaultRecord?.meta ?? null;
  const accounts = (session ? session.accounts : meta?.accounts ?? []).map((account) => ({
    ...account,
    address: account.address.toLowerCase() as WalletAddress,
  }));
  const activeId = session ? session.activeAccount.id : meta?.activeAccountId ?? null;
  const active = accounts.find((account) => account.id === activeId) ?? accounts[0] ?? null;
  snapshot = {
    ready: initialized,
    vault: meta,
    unlocked: Boolean(session),
    accounts,
    activeAccountId: active?.id ?? null,
    activeAddress: active?.address ?? null,
    chainId,
    autoLockMinutes,
    canAddAccount: (session?.secret.kind ?? meta?.kind) === "mnemonic",
    error: initError,
  };
  emit();
}

/* ------------------------------------------------------------- utilities */

function getCrypto(): Crypto {
  if (typeof globalThis.crypto === "undefined" || !globalThis.crypto.subtle) {
    throw new Error(
      "This browser does not provide Web Crypto, which Klurien Wallet needs to encrypt your keys locally. Open the site over HTTPS in a current browser.",
    );
  }
  return globalThis.crypto;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): `0x${string}` {
  let hex = "0x";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex as `0x${string}`;
}

function newId(): string {
  const cryptoApi = getCrypto();
  if (typeof cryptoApi.randomUUID === "function") return cryptoApi.randomUUID();
  const random = cryptoApi.getRandomValues(new Uint8Array(16));
  return Array.from(random, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function readLocal(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocal(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage can be unavailable in private modes; the in-memory value still works.
  }
}

function removeLocal(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Ignore unavailable storage.
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validatePassword(password: string): void {
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Use a wallet password with at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  if (password.length > 200) {
    throw new Error("Wallet password is too long (maximum 200 characters).");
  }
}

function isValidRecord(value: unknown): value is StoredVaultRecord {
  if (!isRecord(value) || value.version !== 1 || value.id !== "primary") return false;
  if (value.kdf !== "PBKDF2-SHA-256") return false;
  if (typeof value.iterations !== "number" || value.iterations < 100_000) return false;
  if (typeof value.salt !== "string" || typeof value.iv !== "string") return false;
  if (typeof value.ciphertext !== "string") return false;
  const meta = value.meta;
  if (!isRecord(meta) || meta.version !== 1) return false;
  if (meta.kind !== "mnemonic" && meta.kind !== "privateKey") return false;
  if (meta.source !== "created" && meta.source !== "imported") return false;
  if (typeof meta.backedUp !== "boolean") return false;
  if (typeof meta.createdAt !== "string" || typeof meta.updatedAt !== "string") return false;
  if (typeof meta.activeAccountId !== "string") return false;
  if (!Array.isArray(meta.accounts) || meta.accounts.length === 0) return false;
  return meta.accounts.every(
    (account) =>
      isRecord(account) &&
      typeof account.id === "string" &&
      typeof account.name === "string" &&
      typeof account.index === "number" &&
      typeof account.address === "string" &&
      /^0x[0-9a-fA-F]{40}$/.test(account.address),
  );
}

/* -------------------------------------------------------------- IndexedDB */

let dbPromise: Promise<IDBDatabase> | null = null;

function openVaultDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(
      new Error("This browser does not provide IndexedDB, so Klurien Wallet cannot store an encrypted vault here."),
    );
  }
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("Could not open browser wallet storage."));
    request.onblocked = () => reject(new Error("Browser wallet storage is blocked by another tab."));
  }).catch((error) => {
    dbPromise = null;
    throw error;
  });
  return dbPromise;
}

async function readVaultRecord(): Promise<StoredVaultRecord | null> {
  const db = await openVaultDb();
  return new Promise<StoredVaultRecord | null>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const request = tx.objectStore(STORE_NAME).get(RECORD_KEY);
    request.onsuccess = () => resolve((request.result as StoredVaultRecord | undefined) ?? null);
    request.onerror = () => reject(request.error ?? new Error("Could not read browser wallet storage."));
  });
}

async function writeVaultRecord(record: StoredVaultRecord): Promise<void> {
  const db = await openVaultDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(record, RECORD_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("Could not save the encrypted wallet to this browser."));
    tx.onabort = () => reject(tx.error ?? new Error("Saving the encrypted wallet was aborted."));
  });
}

async function deleteVaultRecord(): Promise<void> {
  const db = await openVaultDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete(RECORD_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("Could not remove the browser wallet."));
    tx.onabort = () => reject(tx.error ?? new Error("Removing the browser wallet was aborted."));
  });
}

/* ------------------------------------------------------------ cryptography */

async function deriveKey(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
): Promise<CryptoKey> {
  const subtle = getCrypto().subtle;
  const material = await subtle.importKey(
    "raw",
    new TextEncoder().encode(password.normalize("NFKC")),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return subtle.deriveKey(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function encryptSecret(
  key: CryptoKey,
  secret: VaultSecret,
): Promise<{ iv: string; ciphertext: string }> {
  const subtle = getCrypto().subtle;
  const iv = getCrypto().getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(secret));
  const encrypted = await subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: AAD },
    key,
    plaintext,
  );
  return { iv: bytesToBase64(iv), ciphertext: bytesToBase64(new Uint8Array(encrypted)) };
}

function validateSecret(value: unknown): VaultSecret {
  if (!isRecord(value) || value.version !== 1) throw new Error("Decrypted wallet data is invalid.");
  if (value.kind !== "mnemonic" && value.kind !== "privateKey") throw new Error("Decrypted wallet data is invalid.");
  if (typeof value.secret !== "string" || !value.secret) throw new Error("Decrypted wallet data is invalid.");
  if (typeof value.activeAccountId !== "string") throw new Error("Decrypted wallet data is invalid.");
  if (typeof value.backedUp !== "boolean") throw new Error("Decrypted wallet data is invalid.");
  if (value.source !== "created" && value.source !== "imported") throw new Error("Decrypted wallet data is invalid.");
  if (!Array.isArray(value.accounts) || value.accounts.length === 0) {
    throw new Error("Decrypted wallet data is invalid.");
  }
  const accounts: AccountSecretMeta[] = [];
  for (const account of value.accounts) {
    if (
      !isRecord(account) ||
      typeof account.id !== "string" ||
      typeof account.name !== "string" ||
      typeof account.index !== "number" ||
      !Number.isInteger(account.index) ||
      account.index < 0
    ) {
      throw new Error("Decrypted wallet data is invalid.");
    }
    accounts.push({ id: account.id, name: account.name, index: account.index });
  }
  if (!accounts.some((account) => account.id === value.activeAccountId)) {
    throw new Error("Decrypted wallet data is invalid.");
  }
  return {
    version: 1,
    kind: value.kind,
    secret: value.secret,
    accounts,
    activeAccountId: value.activeAccountId,
    backedUp: value.backedUp,
    source: value.source,
  };
}

async function decryptSecret(
  key: CryptoKey,
  ivBase64: string,
  ciphertextBase64: string,
): Promise<VaultSecret> {
  let plaintext: ArrayBuffer;
  try {
    plaintext = await getCrypto().subtle.decrypt(
      { name: "AES-GCM", iv: base64ToBytes(ivBase64), additionalData: AAD },
      key,
      base64ToBytes(ciphertextBase64),
    );
  } catch {
    throw new Error("Incorrect password.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    throw new Error("Decrypted wallet data is invalid.");
  }
  return validateSecret(parsed);
}

/* ----------------------------------------------------------- key derivation */

async function signerForSecret(secret: VaultSecret, accountIndex: number): Promise<LocalAccount> {
  const { mnemonicToAccount, privateKeyToAccount } = await viemAccounts();
  if (secret.kind === "mnemonic") {
    return mnemonicToAccount(secret.secret, { addressIndex: accountIndex });
  }
  return privateKeyToAccount(secret.secret as `0x${string}`);
}

async function deriveAccounts(secret: VaultSecret): Promise<EmbeddedAccount[]> {
  const accounts: EmbeddedAccount[] = [];
  for (const account of secret.accounts) {
    const signer = await signerForSecret(secret, account.index);
    accounts.push({
      id: account.id,
      name: account.name,
      index: account.index,
      address: signer.address.toLowerCase() as WalletAddress,
    });
  }
  return accounts;
}

async function privateKeyForAccount(secret: VaultSecret, accountIndex: number): Promise<`0x${string}`> {
  if (secret.kind === "privateKey") return secret.secret as `0x${string}`;
  const { mnemonicToAccount } = await viemAccounts();
  const signer = mnemonicToAccount(secret.secret, { addressIndex: accountIndex });
  const key = signer.getHdKey().privateKey;
  if (!key) throw new Error("Could not derive a private key for this account.");
  return bytesToHex(key);
}

function buildMeta(
  secret: VaultSecret,
  accounts: EmbeddedAccount[],
  createdAt: string,
  updatedAt: string,
): EmbeddedVaultMeta {
  return {
    version: 1,
    createdAt,
    updatedAt,
    kind: secret.kind,
    source: secret.source,
    backedUp: secret.backedUp,
    accounts,
    activeAccountId: secret.activeAccountId,
  };
}

async function sealVault(
  secret: VaultSecret,
  accounts: EmbeddedAccount[],
  password: string,
  createdAt?: string,
): Promise<{ record: StoredVaultRecord; key: CryptoKey }> {
  const salt = getCrypto().getRandomValues(new Uint8Array(16));
  const key = await deriveKey(password, salt, KDF_ITERATIONS);
  const { iv, ciphertext } = await encryptSecret(key, secret);
  const now = new Date().toISOString();
  const record: StoredVaultRecord = {
    id: "primary",
    version: 1,
    kdf: "PBKDF2-SHA-256",
    iterations: KDF_ITERATIONS,
    salt: bytesToBase64(salt),
    iv,
    ciphertext,
    meta: buildMeta(secret, accounts, createdAt ?? now, now),
  };
  return { record, key };
}

async function decryptRecord(
  record: StoredVaultRecord,
  password: string,
): Promise<{ key: CryptoKey; secret: VaultSecret; accounts: EmbeddedAccount[] }> {
  const key = await deriveKey(password, base64ToBytes(record.salt), record.iterations);
  const secret = await decryptSecret(key, record.iv, record.ciphertext);
  const accounts = await deriveAccounts(secret);
  if (!accounts.some((account) => account.id === secret.activeAccountId)) {
    throw new Error("Decrypted wallet data is invalid.");
  }
  return { key, secret, accounts };
}

/* ---------------------------------------------------------- auto-lock flow */

function clearAutoLockTimer(): void {
  if (autoLockTimer != null && typeof window !== "undefined") {
    window.clearTimeout(autoLockTimer);
    autoLockTimer = null;
  }
}

function lockEmbeddedWallet(): void {
  if (!session) return;
  clearAutoLockTimer();
  session = null;
  rebuildSnapshot();
}

function scheduleAutoLock(): void {
  clearAutoLockTimer();
  if (!session || typeof window === "undefined") return;
  const idleLimit = autoLockMinutes * 60_000;
  const elapsed = Date.now() - lastActivityAt;
  const delay = Math.max(0, idleLimit - elapsed);
  autoLockTimer = window.setTimeout(() => {
    if (!session) return;
    if (Date.now() - lastActivityAt >= autoLockMinutes * 60_000) {
      lockEmbeddedWallet();
    } else {
      scheduleAutoLock();
    }
  }, delay);
}

function noteActivity(): void {
  if (!session) return;
  lastActivityAt = Date.now();
  scheduleAutoLock();
}

function checkIdleLock(): void {
  if (!session) return;
  if (Date.now() - lastActivityAt >= autoLockMinutes * 60_000) {
    lockEmbeddedWallet();
  } else {
    scheduleAutoLock();
  }
}

function attachActivityListeners(): void {
  if (listenersAttached || typeof window === "undefined") return;
  listenersAttached = true;
  window.addEventListener("pointerdown", noteActivity, { capture: true, passive: true });
  window.addEventListener("keydown", noteActivity, { capture: true });
  window.addEventListener("focus", checkIdleLock);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) checkIdleLock();
  });
}

function activateSession(active: ActiveSession): void {
  session = active;
  lastActivityAt = Date.now();
  attachActivityListeners();
  scheduleAutoLock();
  rebuildSnapshot();
}

function requireSession(): ActiveSession {
  if (!session) {
    if (vaultRecord) {
      throw new Error(
        "Klurien Wallet is locked. Open Wallet → Klurien Wallet and unlock it first.",
      );
    }
    throw new Error(
      "No Klurien Wallet exists in this browser yet. Create or import one in Wallet → Klurien Wallet.",
    );
  }
  return session;
}

function makeActiveSession(
  key: CryptoKey,
  record: StoredVaultRecord,
  secret: VaultSecret,
  accounts: EmbeddedAccount[],
): ActiveSession {
  const activeAccount = accounts.find((account) => account.id === secret.activeAccountId);
  if (!activeAccount) throw new Error("The active wallet account could not be resolved.");
  return { key, record, secret, accounts, activeAccount };
}

async function persistSession(secret: VaultSecret, accounts: EmbeddedAccount[]): Promise<void> {
  const active = requireSession();
  const { iv, ciphertext } = await encryptSecret(active.key, secret);
  const now = new Date().toISOString();
  const nextRecord: StoredVaultRecord = {
    ...active.record,
    iv,
    ciphertext,
    meta: buildMeta(secret, accounts, active.record.meta.createdAt, now),
  };
  await writeVaultRecord(nextRecord);
  vaultRecord = nextRecord;
  activateSession(makeActiveSession(active.key, nextRecord, secret, accounts));
}

/* --------------------------------------------------------------- lifecycle */

export async function ensureEmbeddedWalletInitialized(): Promise<void> {
  if (initialized) return;
  if (initPromise) return initPromise;
  initPromise = (async () => {
    if (typeof window === "undefined") return;
    const storedChain = Number(readLocal(CHAIN_KEY));
    if (EMBEDDED_CHAINS.some((chain) => chain.id === storedChain)) chainId = storedChain;
    const storedAutoLock = Number(readLocal(AUTO_LOCK_KEY));
    if (
      AUTO_LOCK_OPTIONS.includes(storedAutoLock as (typeof AUTO_LOCK_OPTIONS)[number]) ||
      (Number.isFinite(storedAutoLock) && storedAutoLock >= 1 && storedAutoLock <= 240)
    ) {
      autoLockMinutes = storedAutoLock;
    }
    attachActivityListeners();
    try {
      const record = await readVaultRecord();
      if (record) {
        if (isValidRecord(record)) {
          vaultRecord = record;
          initError = null;
        } else {
          vaultRecord = null;
          initError =
            "A saved Klurien Wallet vault could not be read. Do not overwrite it unless you have your recovery phrase or private key backed up.";
        }
      }
    } catch (error) {
      initError = error instanceof Error ? error.message : "Browser wallet storage is unavailable.";
    }
    initialized = true;
    rebuildSnapshot();
  })().catch((error) => {
    initError = error instanceof Error ? error.message : "Browser wallet storage is unavailable.";
    initialized = true;
    rebuildSnapshot();
  });
  return initPromise;
}

function ensureNoVaultError(): void {
  if (initError) throw new Error(initError);
}

export function subscribeEmbeddedWallet(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getEmbeddedWalletSnapshot(): EmbeddedWalletSnapshot {
  return snapshot;
}

export function getServerEmbeddedWalletSnapshot(): EmbeddedWalletSnapshot {
  return INITIAL_SNAPSHOT;
}

export function useEmbeddedWallet(): EmbeddedWalletSnapshot {
  const state = useSyncExternalStore(
    subscribeEmbeddedWallet,
    getEmbeddedWalletSnapshot,
    getServerEmbeddedWalletSnapshot,
  );
  // Load the public vault metadata after hydration. Reading IndexedDB is async,
  // so this cannot race the server-rendered snapshot.
  useEffect(() => {
    void ensureEmbeddedWalletInitialized();
  }, []);
  return state;
}

/* ----------------------------------------------------------------- actions */

export interface CreatedEmbeddedWallet {
  address: WalletAddress;
  mnemonic: string;
}

export async function createEmbeddedWallet(password: string): Promise<CreatedEmbeddedWallet> {
  await ensureEmbeddedWalletInitialized();
  ensureNoVaultError();
  if (vaultRecord) {
    throw new Error("A Klurien Wallet already exists in this browser. Reset it from Settings first.");
  }
  validatePassword(password);
  const { generateMnemonic, english, mnemonicToAccount } = await viemAccounts();
  const mnemonic = generateMnemonic(english, 128);
  const signer = mnemonicToAccount(mnemonic, { addressIndex: 0 });
  const accountId = newId();
  const secret: VaultSecret = {
    version: 1,
    kind: "mnemonic",
    secret: mnemonic,
    accounts: [{ id: accountId, name: "Account 1", index: 0 }],
    activeAccountId: accountId,
    backedUp: false,
    source: "created",
  };
  const accounts: EmbeddedAccount[] = [
    {
      id: accountId,
      name: "Account 1",
      index: 0,
      address: signer.address.toLowerCase() as WalletAddress,
    },
  ];
  const { record, key } = await sealVault(secret, accounts, password);
  await writeVaultRecord(record);
  vaultRecord = record;
  const active = makeActiveSession(key, record, secret, accounts);
  activateSession(active);
  return { address: active.activeAccount.address, mnemonic };
}

export type ImportKind = "mnemonic" | "privateKey";

export interface ImportEmbeddedWalletInput {
  kind: ImportKind;
  value: string;
  password: string;
  replaceExisting?: boolean;
}

export async function importEmbeddedWallet(
  input: ImportEmbeddedWalletInput,
): Promise<{ address: WalletAddress }> {
  await ensureEmbeddedWalletInitialized();
  ensureNoVaultError();
  if (vaultRecord && !input.replaceExisting) {
    throw new Error("A Klurien Wallet already exists in this browser. Reset it from Settings first.");
  }
  validatePassword(input.password);
  const [{ mnemonicToAccount, privateKeyToAccount, english }, { validateMnemonic }] =
    await Promise.all([viemAccounts(), bip39()]);
  let normalizedSecret: string;
  let signer: LocalAccount;
  if (input.kind === "mnemonic") {
    normalizedSecret = input.value.trim().toLowerCase().split(/\s+/).filter(Boolean).join(" ");
    const wordCount = normalizedSecret ? normalizedSecret.split(" ").length : 0;
    if (wordCount < 12 || wordCount > 24 || wordCount % 3 !== 0) {
      throw new Error("Enter a 12, 15, 18, 21 or 24-word recovery phrase.");
    }
    if (!validateMnemonic(normalizedSecret, english)) {
      throw new Error(
        "That recovery phrase is not a valid BIP-39 mnemonic. Check the spelling and word order.",
      );
    }
    try {
      signer = mnemonicToAccount(normalizedSecret, { addressIndex: 0 });
    } catch {
      throw new Error(
        "That recovery phrase is not a valid BIP-39 mnemonic. Check the spelling and word order.",
      );
    }
  } else {
    const raw = input.value.trim();
    const withPrefix = raw.startsWith("0x") || raw.startsWith("0X") ? raw : `0x${raw}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(withPrefix)) {
      throw new Error("Enter a 64-character hexadecimal private key (with or without 0x).");
    }
    normalizedSecret = withPrefix.toLowerCase();
    try {
      signer = privateKeyToAccount(normalizedSecret as `0x${string}`);
    } catch {
      throw new Error("That private key is not a valid secp256k1 key.");
    }
  }
  const accountId = newId();
  const secret: VaultSecret = {
    version: 1,
    kind: input.kind,
    secret: normalizedSecret,
    accounts: [{ id: accountId, name: "Account 1", index: 0 }],
    activeAccountId: accountId,
    backedUp: true,
    source: "imported",
  };
  const accounts: EmbeddedAccount[] = [
    {
      id: accountId,
      name: "Account 1",
      index: 0,
      address: signer.address.toLowerCase() as WalletAddress,
    },
  ];
  const { record, key } = await sealVault(secret, accounts, input.password);
  await writeVaultRecord(record);
  vaultRecord = record;
  activateSession(makeActiveSession(key, record, secret, accounts));
  return { address: accounts[0].address };
}

export async function unlockEmbeddedWallet(password: string): Promise<void> {
  await ensureEmbeddedWalletInitialized();
  if (!vaultRecord) throw new Error("No Klurien Wallet exists in this browser yet.");
  const { key, secret, accounts } = await decryptRecord(vaultRecord, password);
  const now = new Date().toISOString();
  const refreshed: StoredVaultRecord = {
    ...vaultRecord,
    meta: buildMeta(secret, accounts, vaultRecord.meta.createdAt, now),
  };
  // Public metadata is derived from the authenticated secret payload on unlock.
  // If the outer metadata was stale or edited, rewrite it (ciphertext is unchanged).
  if (JSON.stringify(refreshed.meta) !== JSON.stringify(vaultRecord.meta)) {
    await writeVaultRecord(refreshed);
  }
  vaultRecord = refreshed;
  activateSession(makeActiveSession(key, refreshed, secret, accounts));
}

export function lockEmbeddedWalletNow(): void {
  lockEmbeddedWallet();
}

export async function markEmbeddedWalletBackedUp(): Promise<void> {
  const active = requireSession();
  if (active.secret.backedUp) return;
  const secret: VaultSecret = { ...active.secret, backedUp: true };
  await persistSession(secret, active.accounts);
}

export async function addEmbeddedAccount(): Promise<EmbeddedAccount> {
  const active = requireSession();
  if (active.secret.kind !== "mnemonic") {
    throw new Error(
      "This wallet was imported from a single private key. Import a recovery phrase to use multiple accounts.",
    );
  }
  const nextIndex = Math.max(...active.secret.accounts.map((account) => account.index)) + 1;
  const signer = await signerForSecret(active.secret, nextIndex);
  const address = signer.address.toLowerCase() as WalletAddress;
  const id = newId();
  const meta: AccountSecretMeta = {
    id,
    name: `Account ${active.secret.accounts.length + 1}`,
    index: nextIndex,
  };
  const secret: VaultSecret = {
    ...active.secret,
    accounts: [...active.secret.accounts, meta],
    activeAccountId: id,
  };
  const accounts: EmbeddedAccount[] = [...active.accounts, { ...meta, address }];
  await persistSession(secret, accounts);
  return { ...meta, address };
}

export async function switchEmbeddedAccount(accountId: string): Promise<void> {
  const active = requireSession();
  if (active.activeAccount.id === accountId) return;
  if (!active.accounts.some((account) => account.id === accountId)) {
    throw new Error("That account does not exist in this wallet.");
  }
  const secret: VaultSecret = { ...active.secret, activeAccountId: accountId };
  await persistSession(secret, active.accounts);
}

export function switchEmbeddedChain(nextChainId: number): void {
  if (!EMBEDDED_CHAINS.some((chain) => chain.id === nextChainId)) {
    throw new Error(`Klurien Wallet does not support chain ${nextChainId}.`);
  }
  if (chainId === nextChainId) return;
  chainId = nextChainId;
  if (typeof window !== "undefined") writeLocal(CHAIN_KEY, String(nextChainId));
  rebuildSnapshot();
}

export function setEmbeddedAutoLock(minutes: number): void {
  if (!Number.isFinite(minutes) || minutes < 1 || minutes > 240) {
    throw new Error("Choose an auto-lock timeout between 1 and 240 minutes.");
  }
  autoLockMinutes = Math.round(minutes);
  if (typeof window !== "undefined") writeLocal(AUTO_LOCK_KEY, String(autoLockMinutes));
  if (session) {
    lastActivityAt = Date.now();
    scheduleAutoLock();
  }
  rebuildSnapshot();
}

export async function revealEmbeddedRecoveryPhrase(
  password: string,
): Promise<{ words: string[]; mnemonic: string }> {
  await ensureEmbeddedWalletInitialized();
  if (!vaultRecord) throw new Error("No Klurien Wallet exists in this browser yet.");
  const { secret } = await decryptRecord(vaultRecord, password);
  if (secret.kind !== "mnemonic") {
    throw new Error(
      "This wallet was imported with a private key and has no recovery phrase. Export the private key from Settings instead.",
    );
  }
  return { words: secret.secret.split(" "), mnemonic: secret.secret };
}

export async function revealEmbeddedPrivateKey(
  password: string,
): Promise<{ privateKey: `0x${string}`; address: WalletAddress }> {
  await ensureEmbeddedWalletInitialized();
  if (!vaultRecord) throw new Error("No Klurien Wallet exists in this browser yet.");
  const { secret } = await decryptRecord(vaultRecord, password);
  const activeMeta = secret.accounts.find((account) => account.id === secret.activeAccountId);
  if (!activeMeta) throw new Error("The active wallet account could not be resolved.");
  const signer = await signerForSecret(secret, activeMeta.index);
  const privateKey = await privateKeyForAccount(secret, activeMeta.index);
  return { privateKey, address: signer.address.toLowerCase() as WalletAddress };
}

export async function changeEmbeddedPassword(
  currentPassword: string,
  newPassword: string,
): Promise<void> {
  await ensureEmbeddedWalletInitialized();
  if (!vaultRecord) throw new Error("No Klurien Wallet exists in this browser yet.");
  validatePassword(newPassword);
  const { secret, accounts } = await decryptRecord(vaultRecord, currentPassword);
  const { record, key } = await sealVault(
    secret,
    accounts,
    newPassword,
    vaultRecord.meta.createdAt,
  );
  await writeVaultRecord(record);
  vaultRecord = record;
  if (session) {
    activateSession(makeActiveSession(key, record, secret, accounts));
  } else {
    rebuildSnapshot();
  }
}

export async function resetEmbeddedWallet(password: string): Promise<void> {
  await ensureEmbeddedWalletInitialized();
  if (!vaultRecord) throw new Error("No Klurien Wallet exists in this browser yet.");
  // Password confirmation prevents an idle unlocked tab from deleting the vault.
  await decryptRecord(vaultRecord, password);
  await deleteVaultRecord();
  clearAutoLockTimer();
  session = null;
  vaultRecord = null;
  initError = null;
  if (typeof window !== "undefined") removeLocal(WALLET_SOURCE_KEY);
  rebuildSnapshot();
}

/* ------------------------------------------------------- EIP-1193 provider */

function assertActiveAddress(active: ActiveSession, requested: unknown): void {
  if (typeof requested !== "string" || requested.toLowerCase() !== active.activeAccount.address) {
    throw Object.assign(
      new Error(
        `Klurien Wallet's active account is ${active.activeAccount.address}. Switch accounts in Wallet → Klurien Wallet or request the active address.`,
      ),
      { code: 4100 },
    );
  }
}

function assertSessionUnchanged(starting: ActiveSession): void {
  if (!session || session.key !== starting.key || session.activeAccount.id !== starting.activeAccount.id) {
    throw Object.assign(
      new Error("The active Klurien Wallet account changed before signing completed. Review and try again."),
      { code: 4100 },
    );
  }
}

function providerError(message: string, code: number): Error & { code: number } {
  return Object.assign(new Error(message), { code });
}

/**
 * EIP-1193-compatible local provider. Requests fail with a clear message when
 * the wallet is locked, no vault exists, or the requested account is not active.
 */
export function getEmbeddedWalletProvider(): Eip1193Provider {
  return {
    async request(args) {
      await ensureEmbeddedWalletInitialized();
      const active = requireSession();
      const params = Array.isArray(args.params) ? args.params : [];

      switch (args.method) {
        case "eth_accounts":
        case "eth_requestAccounts":
          return [active.activeAccount.address];
        case "eth_chainId":
          return `0x${chainId.toString(16)}`;
        case "net_version":
          return String(chainId);
        case "personal_sign": {
          const [data, requested] = params as [unknown, unknown];
          assertActiveAddress(active, requested);
          if (typeof data !== "string") {
            throw providerError("personal_sign requires a message to sign.", -32602);
          }
          let raw: `0x${string}`;
          if (/^0x[0-9a-fA-F]*$/.test(data)) {
            raw = (data.length % 2 === 0 ? data : `0x0${data.slice(2)}`) as `0x${string}`;
          } else {
            raw = bytesToHex(new TextEncoder().encode(data));
          }
          const signer = await signerForSecret(active.secret, active.activeAccount.index);
          const signature = await signer.signMessage({ message: { raw } });
          assertSessionUnchanged(active);
          return signature;
        }
        case "eth_signTypedData_v4": {
          const [requested, payload] = params as [unknown, unknown];
          assertActiveAddress(active, requested);
          let typed: unknown = payload;
          if (typeof payload === "string") {
            try {
              typed = JSON.parse(payload);
            } catch {
              throw providerError("The typed data payload is not valid JSON.", -32602);
            }
          }
          if (
            !isRecord(typed) ||
            !isRecord(typed.types) ||
            !isRecord(typed.domain) ||
            !isRecord(typed.message) ||
            typeof typed.primaryType !== "string"
          ) {
            throw providerError("The typed data payload is missing required fields.", -32602);
          }
          const signer = await signerForSecret(active.secret, active.activeAccount.index);
          const signature = await signer.signTypedData({
            domain: typed.domain,
            types: typed.types,
            primaryType: typed.primaryType,
            message: typed.message,
          } as Parameters<LocalAccount["signTypedData"]>[0]);
          assertSessionUnchanged(active);
          return signature;
        }
        case "wallet_switchEthereumChain": {
          const first = params[0];
          if (!isRecord(first) || typeof first.chainId !== "string" || !/^0x[0-9a-fA-F]+$/.test(first.chainId)) {
            throw providerError("wallet_switchEthereumChain requires a hex chainId.", -32602);
          }
          const next = Number.parseInt(first.chainId, 16);
          if (!EMBEDDED_CHAINS.some((chain) => chain.id === next)) {
            throw providerError(
              `Klurien Wallet supports Ethereum, Base, Optimism and Polygon. Chain ${next} is not supported.`,
              4902,
            );
          }
          switchEmbeddedChain(next);
          return null;
        }
        case "eth_sendTransaction":
        case "eth_signTransaction":
        case "eth_sendRawTransaction":
          throw providerError(
            "Klurien Wallet does not sign or broadcast transfers in this build.",
            4200,
          );
        default:
          throw providerError(
            `Klurien Wallet does not support the ${args.method} method.`,
            4200,
          );
      }
    },
  };
}
