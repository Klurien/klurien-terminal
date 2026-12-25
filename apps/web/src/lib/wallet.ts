import type { ExchangeClient } from "@nktkas/hyperliquid";
import type { AbstractViemJsonRpcAccount } from "@nktkas/hyperliquid/signing";

import { getEmbeddedWalletProvider } from "./embeddedWallet";

/**
 * Browser wallet connectivity helpers (EIP-1193).
 *
 * These helpers ask the selected signing wallet for its public account and,
 * when the user explicitly approves an action, for a signature over a
 * server-provided message or a Hyperliquid typed-data payload. The wallet can
 * be an injected EVM extension or Klurien's own browser-local self-custody
 * wallet; in both cases signing happens in the browser and no key, seed phrase
 * or signature is sent to Klurien servers for storage.
 */

export interface Eip1193Provider {
  request(args: { method: string; params?: unknown[] | object }): Promise<unknown>;
}

declare global {
  interface Window {
    ethereum?: Eip1193Provider;
  }
}

export type WalletAddress = `0x${string}`;
export type HyperliquidNetwork = "testnet" | "mainnet";
export type HyperliquidOrderParams = Parameters<ExchangeClient["order"]>[0];
export type HyperliquidCancelParams = Parameters<ExchangeClient["cancel"]>[0];
export type HyperliquidLeverageParams = Parameters<ExchangeClient["updateLeverage"]>[0];

export interface HyperliquidBookLevel {
  px: string;
  sz: string;
  n: number;
}

export interface HyperliquidBook {
  coin: string;
  time: number;
  levels: [HyperliquidBookLevel[], HyperliquidBookLevel[]];
}

export type HyperliquidSubmissionStage = "venue" | "wallet" | "transport";

export interface HyperliquidSubmitResult {
  /** True only when the SDK received and parsed a successful venue response. */
  acceptedBySdk: boolean;
  /**
   * Raw venue response when one exists, including structured venue errors such
   * as an unfunded account or a rejected order. Null for wallet/transport errors.
   */
  venueResponse: Record<string, unknown> | null;
  /**
   * Where the failure happened:
   * - `wallet`: the user rejected or cancelled the signature request. No order
   *   was sent and the intent can be retried while it is unexpired.
   * - `venue`: the venue returned a structured API error response.
   * - `transport`: the SDK request failed without a venue response (network,
   *   timeout, or SDK validation). Submission outcome is unknown.
   */
  stage: HyperliquidSubmissionStage;
  message: string;
}

const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;
const SIGNATURE_RE = /^0x[0-9a-fA-F]{130}$/;

export class WalletSignatureError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WalletSignatureError";
  }
}

export function isEvmAddress(value: string): boolean {
  return ADDRESS_RE.test(value);
}

export function sameAddress(a: string | null | undefined, b: string | null | undefined): boolean {
  return Boolean(a && b && a.toLowerCase() === b.toLowerCase());
}

export function shortAddress(address: string, edge = 4): string {
  if (address.length <= 2 + edge * 2) return address;
  return `${address.slice(0, 2 + edge)}…${address.slice(-edge)}`;
}

export function getBrowserWallet(): Eip1193Provider {
  if (typeof window === "undefined" || !window.ethereum) {
    throw new Error(
      "No EIP-1193 browser wallet detected. Open this in a browser with an EVM wallet extension, or use Klurien Wallet in Wallet Center.",
    );
  }
  return window.ethereum;
}

export type WalletSourcePreference = "browser" | "embedded";

const WALLET_SOURCE_KEY = "klurien.walletSource.v1";

export function getWalletSourcePreference(): WalletSourcePreference | null {
  if (typeof window === "undefined") return null;
  try {
    const stored = window.localStorage.getItem(WALLET_SOURCE_KEY);
    return stored === "embedded" || stored === "browser" ? stored : null;
  } catch {
    return null;
  }
}

export function setWalletSourcePreference(source: WalletSourcePreference): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(WALLET_SOURCE_KEY, source);
  } catch {
    // Storage unavailable: the fallback order still prefers an installed extension.
  }
}

/**
 * Pick the wallet that signs Klurien actions. An explicitly verified wallet
 * source wins; otherwise an installed EIP-1193 extension keeps the existing
 * behavior, and Klurien's browser-local wallet is the fallback when no
 * extension exists. Rejections and locked-wallet errors surface from the
 * provider on the first `eth_accounts` request.
 */
export function getSigningWallet(): Eip1193Provider {
  if (typeof window === "undefined") return getBrowserWallet();
  const preference = getWalletSourcePreference();
  if (preference === "embedded") return getEmbeddedWalletProvider();
  if (window.ethereum) return window.ethereum;
  return getEmbeddedWalletProvider();
}

function toAddress(value: unknown): WalletAddress | null {
  if (typeof value !== "string" || !ADDRESS_RE.test(value)) return null;
  return value.toLowerCase() as WalletAddress;
}

function parseChainId(value: unknown): number {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) {
    throw new Error("The wallet returned an unreadable chain id.");
  }
  const parsed = Number.parseInt(value, 16);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error("The wallet returned an unsupported chain id.");
  }
  return parsed;
}

async function requestAccounts(
  provider: Eip1193Provider,
  requestAccess: boolean,
): Promise<WalletAddress[]> {
  const method = requestAccess ? "eth_requestAccounts" : "eth_accounts";
  const raw = await provider.request({ method });
  if (!Array.isArray(raw)) {
    throw new Error("The wallet did not return an account list.");
  }
  const accounts: WalletAddress[] = [];
  for (const item of raw) {
    const address = toAddress(item);
    if (address && !accounts.includes(address)) accounts.push(address);
  }
  if (accounts.length === 0) {
    throw new Error(
      requestAccess
        ? "The wallet did not return a valid EVM account."
        : "No account is connected in the browser wallet. Open Wallet to connect one.",
    );
  }
  return accounts;
}

/**
 * Ask the wallet for its active account and chain. With requestAccess=false
 * this never opens a wallet prompt; it only reads already-authorized accounts.
 */
export async function getConnectedWallet(
  provider: Eip1193Provider,
  requestAccess = true,
): Promise<{ address: WalletAddress; chainId: number }> {
  const accounts = await requestAccounts(provider, requestAccess);
  const chainId = parseChainId(await provider.request({ method: "eth_chainId" }));
  return { address: accounts[0], chainId };
}

export async function listWalletAccounts(
  provider: Eip1193Provider,
  requestAccess = false,
): Promise<WalletAddress[]> {
  return requestAccounts(provider, requestAccess);
}

function walletErrorCode(error: unknown): number | string | null {
  if (typeof error !== "object" || error === null) return null;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "number" || typeof code === "string") return code;
  return null;
}

function describeWalletError(error: unknown): string {
  const code = walletErrorCode(error);
  const raw =
    error instanceof Error && error.message
      ? error.message
      : typeof error === "string"
        ? error
        : "The wallet request failed.";
  if (
    code === 4001 ||
    code === "ACTION_REJECTED" ||
    /user rejected|user denied|rejected the request|request rejected/i.test(raw)
  ) {
    return "The wallet rejected the signature request.";
  }
  return raw;
}

async function requestSignature(
  provider: Eip1193Provider,
  method: string,
  params: unknown[],
): Promise<string> {
  let signature: unknown;
  try {
    signature = await provider.request({ method, params });
  } catch (error) {
    throw new WalletSignatureError(describeWalletError(error), { cause: error });
  }
  if (typeof signature !== "string" || !SIGNATURE_RE.test(signature)) {
    throw new WalletSignatureError(
      "The wallet returned an unsupported signature format. Only 65-byte EOA signatures are " +
        "supported; smart-contract wallet (EIP-1271) signatures are not yet verified.",
    );
  }
  const recovery = Number.parseInt(signature.slice(-2), 16);
  if (recovery !== 0 && recovery !== 1 && recovery !== 27 && recovery !== 28) {
    throw new WalletSignatureError(
      "The wallet returned a signature with an unsupported recovery value. Only EOA " +
        "signatures are supported; smart-contract wallet (EIP-1271) signatures are not yet verified.",
    );
  }
  return signature;
}

function utf8ToHex(message: string): string {
  const bytes = new TextEncoder().encode(message);
  let hex = "0x";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/**
 * EIP-191 personal_sign over the exact server-provided ownership challenge.
 * The message is UTF-8 hex-encoded, the wire format EIP-191 wallets expect.
 */
export async function personalSign(
  provider: Eip1193Provider,
  address: WalletAddress,
  message: string,
): Promise<string> {
  return requestSignature(provider, "personal_sign", [utf8ToHex(message), address]);
}

/**
 * Wrap an EIP-1193 wallet as the JSON-RPC account shape expected by
 * `@nktkas/hyperliquid`. The linked address is pinned so the SDK can only sign
 * for the address the user proved ownership of. Typed data always comes from
 * the SDK; Klurien never constructs or stores a signature.
 */
export function createHyperliquidWallet(
  provider: Eip1193Provider,
  address: WalletAddress,
): AbstractViemJsonRpcAccount {
  return {
    async getAddresses() {
      return [address];
    },
    async getChainId() {
      return parseChainId(await provider.request({ method: "eth_chainId" }));
    },
    async signTypedData(params) {
      const typedData = {
        types: params.types,
        primaryType: params.primaryType,
        domain: params.domain,
        message: params.message,
      };
      const signature = await requestSignature(provider, "eth_signTypedData_v4", [
        address,
        JSON.stringify(typedData),
      ]);
      return signature as `0x${string}`;
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorInCauseChain(
  error: unknown,
  predicate: (candidate: unknown) => boolean,
): unknown | null {
  let current: unknown = error;
  for (let depth = 0; depth < 8; depth += 1) {
    if (predicate(current)) return current;
    if (typeof current !== "object" || current === null) return null;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

function errorName(candidate: unknown): string | null {
  if (typeof candidate !== "object" || candidate === null) return null;
  const name = (candidate as { name?: unknown }).name;
  return typeof name === "string" ? name : null;
}

function venueErrorMessage(error: unknown, response: Record<string, unknown> | null): string {
  if (response) {
    for (const key of ["error", "response", "message", "detail"]) {
      const value = response[key];
      if (typeof value === "string" && value.trim()) return value;
    }
  }
  return error instanceof Error && error.message ? error.message : "The venue rejected the request.";
}

/**
 * Sign and submit a Hyperliquid order directly from the browser using the
 * official community TypeScript SDK. The network is chosen by the immutable
 * server intent (`testnet` or authorized `mainnet`); this function never
 * invents it.
 *
 * Distinguishes wallet rejection (nothing sent), structured venue errors, and
 * transport ambiguity (nothing observed from the venue) so the caller can
 * report each outcome honestly.
 */
export async function submitHyperliquidOrder(
  provider: Eip1193Provider,
  address: WalletAddress,
  params: HyperliquidOrderParams,
  network: HyperliquidNetwork,
): Promise<HyperliquidSubmitResult> {
  try {
    const { ExchangeClient, HttpTransport } = await import("@nktkas/hyperliquid");
    const transport = new HttpTransport({ isTestnet: network === "testnet", timeout: 15_000 });
    const exchange = new ExchangeClient({
      transport,
      wallet: createHyperliquidWallet(provider, address),
    });
    const response = await exchange.order(params);
    if (!isRecord(response)) {
      return {
        acceptedBySdk: false,
        venueResponse: null,
        stage: "transport",
        message: "Hyperliquid returned an unexpected response shape.",
      };
    }
    return {
      acceptedBySdk: true,
      venueResponse: response,
      stage: "venue",
      message: "Hyperliquid accepted the order request.",
    };
  } catch (error) {
    const walletFailure = errorInCauseChain(
      error,
      (candidate) =>
        candidate instanceof WalletSignatureError ||
        walletErrorCode(candidate) === 4001 ||
        walletErrorCode(candidate) === "ACTION_REJECTED" ||
        errorName(candidate) === "AbstractWalletError",
    );
    if (walletFailure) {
      // Every wallet-stage failure happens before the SDK sends anything:
      // no order left the browser, so the intent can still be retried.
      let description = "The wallet could not sign the order request.";
      const signatureError = errorInCauseChain(
        error,
        (candidate) => candidate instanceof WalletSignatureError,
      );
      if (signatureError instanceof WalletSignatureError) {
        description = signatureError.message;
      } else {
        const providerError = errorInCauseChain(error, (candidate) => {
          const code = walletErrorCode(candidate);
          return code === 4001 || code === "ACTION_REJECTED";
        });
        if (providerError) {
          description = describeWalletError(providerError);
        } else if (walletFailure instanceof Error && walletFailure.message) {
          description = walletFailure.message;
        }
      }
      return {
        acceptedBySdk: false,
        venueResponse: null,
        stage: "wallet",
        message: `${description} No order was sent.`,
      };
    }

    const isVenueApiError =
      typeof error === "object" &&
      error !== null &&
      (error as { name?: unknown }).name === "ApiRequestError";
    if (isVenueApiError) {
      const rawResponse = (error as { response?: unknown }).response;
      const response = isRecord(rawResponse) ? rawResponse : null;
      return {
        acceptedBySdk: false,
        venueResponse: response ?? (rawResponse != null ? { detail: String(rawResponse) } : null),
        stage: "venue",
        message: venueErrorMessage(error, response),
      };
    }

    // Transport/SDK failure after the wallet may have signed: the request
    // might or might not have reached the venue. Callers must record this as
    // "unknown" rather than success or failure.
    const message =
      error instanceof Error && error.message
        ? error.message
        : `The ${network} request failed without a venue response.`;
    return {
      acceptedBySdk: false,
      venueResponse: null,
      stage: "transport",
      message,
    };
  }
}

/**
 * Sign and submit a venue-side cancel for existing open orders. The wallet
 * signs the cancel action; Klurien never holds the key or relays it.
 */
export async function cancelHyperliquidOrders(
  provider: Eip1193Provider,
  address: WalletAddress,
  params: HyperliquidCancelParams,
  network: HyperliquidNetwork,
): Promise<HyperliquidSubmitResult> {
  try {
    const { ExchangeClient, HttpTransport } = await import("@nktkas/hyperliquid");
    const transport = new HttpTransport({ isTestnet: network === "testnet", timeout: 15_000 });
    const exchange = new ExchangeClient({
      transport,
      wallet: createHyperliquidWallet(provider, address),
    });
    const response = await exchange.cancel(params);
    if (!isRecord(response)) {
      return {
        acceptedBySdk: false,
        venueResponse: null,
        stage: "transport",
        message: "Hyperliquid returned an unexpected cancel response shape.",
      };
    }
    return {
      acceptedBySdk: true,
      venueResponse: response,
      stage: "venue",
      message: "Hyperliquid accepted the cancel request.",
    };
  } catch (error) {
    const walletFailure = errorInCauseChain(
      error,
      (candidate) =>
        candidate instanceof WalletSignatureError ||
        walletErrorCode(candidate) === 4001 ||
        walletErrorCode(candidate) === "ACTION_REJECTED" ||
        errorName(candidate) === "AbstractWalletError",
    );
    if (walletFailure) {
      return {
        acceptedBySdk: false,
        venueResponse: null,
        stage: "wallet",
        message: "The wallet could not sign the cancel request. Nothing was sent.",
      };
    }
    const isVenueApiError =
      typeof error === "object" &&
      error !== null &&
      (error as { name?: unknown }).name === "ApiRequestError";
    if (isVenueApiError) {
      const rawResponse = (error as { response?: unknown }).response;
      const response = isRecord(rawResponse) ? rawResponse : null;
      return {
        acceptedBySdk: false,
        venueResponse: response ?? (rawResponse != null ? { detail: String(rawResponse) } : null),
        stage: "venue",
        message: venueErrorMessage(error, response),
      };
    }
    return {
      acceptedBySdk: false,
      venueResponse: null,
      stage: "transport",
      message: error instanceof Error ? error.message : "The cancel request failed without a venue response.",
    };
  }
}

/** Public L2 order-book snapshot for the selected network. No wallet involved. */
export async function fetchHyperliquidBook(
  coin: string,
  network: HyperliquidNetwork,
): Promise<HyperliquidBook> {
  const { HttpTransport, InfoClient } = await import("@nktkas/hyperliquid");
  const transport = new HttpTransport({ isTestnet: network === "testnet", timeout: 10_000 });
  const info = new InfoClient({ transport });
  const book = await info.l2Book({ coin });
  if (!book) throw new Error(`Hyperliquid ${network} returned no order book for ${coin}.`);
  return book as HyperliquidBook;
}

/** Wallet-signed venue leverage change. The venue account is the source of truth. */
export async function setHyperliquidLeverage(
  provider: Eip1193Provider,
  address: WalletAddress,
  params: HyperliquidLeverageParams,
  network: HyperliquidNetwork,
): Promise<HyperliquidSubmitResult> {
  try {
    const { ExchangeClient, HttpTransport } = await import("@nktkas/hyperliquid");
    const transport = new HttpTransport({ isTestnet: network === "testnet", timeout: 15_000 });
    const exchange = new ExchangeClient({
      transport,
      wallet: createHyperliquidWallet(provider, address),
    });
    const response = await exchange.updateLeverage(params);
    if (!isRecord(response)) {
      return {
        acceptedBySdk: false,
        venueResponse: null,
        stage: "transport",
        message: "Hyperliquid returned an unexpected leverage response shape.",
      };
    }
    return {
      acceptedBySdk: true,
      venueResponse: response,
      stage: "venue",
      message: "Hyperliquid accepted the leverage update.",
    };
  } catch (error) {
    const walletFailure = errorInCauseChain(
      error,
      (candidate) =>
        candidate instanceof WalletSignatureError ||
        walletErrorCode(candidate) === 4001 ||
        walletErrorCode(candidate) === "ACTION_REJECTED" ||
        errorName(candidate) === "AbstractWalletError",
    );
    if (walletFailure) {
      return {
        acceptedBySdk: false,
        venueResponse: null,
        stage: "wallet",
        message: "The wallet could not sign the leverage update. Nothing was sent.",
      };
    }
    const isVenueApiError =
      typeof error === "object" &&
      error !== null &&
      (error as { name?: unknown }).name === "ApiRequestError";
    if (isVenueApiError) {
      const rawResponse = (error as { response?: unknown }).response;
      const response = isRecord(rawResponse) ? rawResponse : null;
      return {
        acceptedBySdk: false,
        venueResponse: response ?? (rawResponse != null ? { detail: String(rawResponse) } : null),
        stage: "venue",
        message: venueErrorMessage(error, response),
      };
    }
    return {
      acceptedBySdk: false,
      venueResponse: null,
      stage: "transport",
      message:
        error instanceof Error ? error.message : "The leverage update failed without a venue response.",
    };
  }
}
