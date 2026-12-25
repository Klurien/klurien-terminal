import type {
  AdminAuditEnvelope,
  AdminFetchesEnvelope,
  AdminOverviewEnvelope,
  AdminUser,
  AdminUsersEnvelope,
  AlertDeleteEnvelope,
  AlertEnvelope,
  AlertEventsEnvelope,
  AlertsEnvelope,
  AlertKind,
  ApiErrorBody,
  ApiKeySecretEnvelope,
  ApiKeysEnvelope,
  AssistantChatEnvelope,
  AuthEnvelope,
  CompanyCompareEnvelope,
  CompanyEnvelope,
  CompanyScreenerEnvelope,
  CompanyFilingsEnvelope,
  CompanyStatementsEnvelope,
  CreateOrderIntentRequest,
  CryptoAssetEnvelope,
  CryptoCatalogEnvelope,
  CryptoCategoriesEnvelope,
  CryptoMarketsEnvelope,
  CryptoOverviewEnvelope,
  ExecutionCapabilitiesEnvelope,
  HealthEnvelope,
  MainnetAuthorizationEnvelope,
  MainnetAuthorizationRecord,
  AssistantMessage,
  NewsEnvelope,
  MainnetAuthorizationsEnvelope,
  OhlcvEnvelope,
  OnrampConfigEnvelope,
  OnrampSessionEnvelope,
  OrderIntentEnvelope,
  OrderIntentsEnvelope,
  ProvidersEnvelope,
  QuantLabCapabilitiesEnvelope,
  QuantLabRequest,
  ResearchEnvelope,
  ResearchListEnvelope,
  ResearchVerifyEnvelope,
  QuotesEnvelope,
  QuoteEnvelope,
  SearchEnvelope,
  VenueAccountEnvelope,
  VenueMidEnvelope,
  WalletChallengeEnvelope,
  WalletEnvelope,
  WalletsEnvelope,
  WatchlistEnvelope,
  WatchlistsEnvelope,
  WorkspaceEnvelope,
  WorkspacesEnvelope,
} from "./types";

const CONFIGURED_API = process.env.NEXT_PUBLIC_KLURIEN_API?.replace(/\/$/, "");
// In production the terminal and the API are served from one Vercel Services
// domain, so relative URLs keep session cookies first-party. Local development
// talks to the API on its own port.
const API_BASE =
  CONFIGURED_API ?? (process.env.NODE_ENV === "production" ? "" : "http://127.0.0.1:8000");

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly detail?: string | null;

  constructor(message: string, code: string, status: number, detail?: string | null) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

function buildUrl(path: string, params?: Record<string, string | number | undefined>): string {
  const origin =
    API_BASE || (typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:3000");
  const url = new URL(`${origin}${path}`);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== "") {
        url.searchParams.set(key, String(value));
      }
    }
  }
  return url.toString();
}

async function readJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let body: ApiErrorBody | null = null;
    try {
      body = (await response.json()) as ApiErrorBody;
    } catch {
      // Non-JSON error response.
    }
    const baseMessage =
      body?.error?.message ?? `API request failed with HTTP ${response.status}.`;
    throw new ApiError(
      response.status === 429
        ? `${baseMessage} Rate limit reached (HTTP 429) — wait a few seconds before retrying.`
        : baseMessage,
      body?.error?.code ?? (response.status === 429 ? "rate_limited" : "http_error"),
      response.status,
      body?.error?.detail,
    );
  }
  return (await response.json()) as T;
}

const CSRF_COOKIE = "klurien_csrf";
const CSRF_HEADER = "X-CSRF-Token";
const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function readCookie(name: string): string | null {
  if (typeof document === "undefined") return null;
  const prefix = `${name}=`;
  for (const part of document.cookie.split(";")) {
    const entry = part.trim();
    if (!entry.startsWith(prefix)) continue;
    const raw = entry.slice(prefix.length);
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

function requestHeaders(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  body: unknown,
): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (UNSAFE_METHODS.has(method)) {
    // Companion to the httpOnly session cookie, issued by the API and bound to
    // the session row. Required on every cookie-authenticated write.
    const csrf = readCookie(CSRF_COOKIE);
    if (csrf) headers[CSRF_HEADER] = csrf;
  }
  return headers;
}

async function request<T>(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  options: {
    params?: Record<string, string | number | undefined>;
    body?: unknown;
    signal?: AbortSignal;
  } = {},
): Promise<T> {
  const send = async (): Promise<Response> => {
    try {
      return await fetch(buildUrl(path, options.params), {
        method,
        signal: options.signal,
        // Session cookies are httpOnly; the browser attaches them here.
        credentials: "include",
        headers: requestHeaders(method, options.body),
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        cache: "no-store",
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        throw error;
      }
      throw new ApiError(
        `Cannot reach the Klurien API at ${API_BASE || "the same-origin /api route"}. ` +
          "Start the backend or check NEXT_PUBLIC_KLURIEN_API.",
        "network_error",
        0,
      );
    }
  };

  let response = await send();
  if (response.status === 403 && UNSAFE_METHODS.has(method)) {
    let code: string | undefined;
    try {
      code = ((await response.clone().json()) as ApiErrorBody)?.error?.code;
    } catch {
      // Not a structured API error.
    }
    if (code === "csrf_failed") {
      // A session created before CSRF existed, or a companion cookie cleared
      // while the session cookie survived: a safe request provisions or
      // reissues the session-bound token. The rejected write never reached
      // its route handler, so retrying once is safe.
      try {
        await fetch(buildUrl("/api/v1/auth/me"), {
          method: "GET",
          credentials: "include",
          headers: { Accept: "application/json" },
          cache: "no-store",
        });
      } catch {
        // Surface the original API error below.
      }
      response = await send();
    }
  }
  return readJson<T>(response);
}

// Short-lived quote cache and in-flight coalescing so several widgets asking
// for the same symbols (shell, wallet, visual panels) spend one API request
// instead of hammering the public aggregator and tripping rate limits.
const MARKET_QUOTES_TTL_MS = 2_000;
const CRYPTO_QUOTES_TTL_MS = 12_000;
const getCache = new Map<string, { at: number; value: unknown }>();
const getInflight = new Map<string, Promise<unknown>>();

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

function normalizeSymbolKey(symbols: string[]): string {
  return Array.from(new Set(symbols.map((symbol) => symbol.toUpperCase())))
    .sort()
    .join(",");
}

/**
 * Coalesces concurrent identical GETs and caches successful responses for a
 * short window. Caller aborts still reject that caller, but do not cancel the
 * shared request that other widgets may be awaiting.
 */
function cachedGet<T>(
  path: string,
  params: Record<string, string | number | undefined>,
  cacheKey: string,
  ttlMs: number,
  signal?: AbortSignal,
): Promise<T> {
  const cached = getCache.get(cacheKey);
  if (cached && Date.now() - cached.at < ttlMs) {
    return abortable(Promise.resolve(cached.value as T), signal);
  }
  let pending = getInflight.get(cacheKey) as Promise<T> | undefined;
  if (!pending) {
    pending = request<T>("GET", path, { params })
      .then((value) => {
        getCache.set(cacheKey, { at: Date.now(), value });
        return value;
      })
      .finally(() => {
        getInflight.delete(cacheKey);
      });
    getInflight.set(cacheKey, pending as Promise<unknown>);
  }
  return abortable(pending, signal);
}

function cachedMarketQuotes(symbols: string[], signal?: AbortSignal): Promise<QuotesEnvelope> {
  const key = normalizeSymbolKey(symbols);
  return cachedGet<QuotesEnvelope>(
    "/api/v1/market/quotes",
    { symbols: symbols.join(",") },
    `market-quotes|${key}`,
    MARKET_QUOTES_TTL_MS,
    signal,
  );
}

function cachedCryptoQuotes(symbols: string[], signal?: AbortSignal): Promise<QuotesEnvelope> {
  const key = normalizeSymbolKey(symbols);
  return cachedGet<QuotesEnvelope>(
    "/api/v1/crypto/quotes",
    { symbols: symbols.join(",") },
    `crypto-quotes|${key}`,
    CRYPTO_QUOTES_TTL_MS,
    signal,
  );
}

export const api = {
  ohlcv(
    symbol: string,
    interval: string,
    range: string,
    signal?: AbortSignal,
  ): Promise<OhlcvEnvelope> {
    return request<OhlcvEnvelope>("GET", "/api/v1/market/ohlcv", {
      params: { symbol, interval, range },
      signal,
    });
  },

  quote(symbol: string, signal?: AbortSignal): Promise<QuoteEnvelope> {
    return request<QuoteEnvelope>("GET", "/api/v1/market/quote", {
      params: { symbol },
      signal,
    });
  },

  quotes(symbols: string[], signal?: AbortSignal): Promise<QuotesEnvelope> {
    return cachedMarketQuotes(symbols, signal);
  },

  cryptoCatalog(signal?: AbortSignal): Promise<CryptoCatalogEnvelope> {
    return request<CryptoCatalogEnvelope>("GET", "/api/v1/market/crypto/catalog", { signal });
  },

  cryptoOverview(signal?: AbortSignal): Promise<CryptoOverviewEnvelope> {
    return request<CryptoOverviewEnvelope>("GET", "/api/v1/crypto/overview", { signal });
  },

  assistantChat(
    messages: AssistantMessage[],
    context: { view?: string; symbol?: string },
    signal?: AbortSignal,
  ): Promise<AssistantChatEnvelope> {
    return request<AssistantChatEnvelope>("POST", "/api/v1/assistant/chat", {
      body: { messages, context },
      signal,
    });
  },

  news(limit = 40, signal?: AbortSignal): Promise<NewsEnvelope> {
    return request<NewsEnvelope>("GET", "/api/v1/news", {
      params: { limit },
      signal,
    });
  },

  cryptoMarkets(
    page = 1,
    perPage = 100,
    order = "market_cap_desc",
    category: string | null = null,
    signal?: AbortSignal,
  ): Promise<CryptoMarketsEnvelope> {
    return request<CryptoMarketsEnvelope>("GET", "/api/v1/crypto/markets", {
      params: { page, per_page: perPage, order, category: category ?? undefined },
      signal,
    });
  },

  cryptoCategories(signal?: AbortSignal): Promise<CryptoCategoriesEnvelope> {
    return request<CryptoCategoriesEnvelope>("GET", "/api/v1/crypto/categories", { signal });
  },

  cryptoAsset(id: string, signal?: AbortSignal): Promise<CryptoAssetEnvelope> {
    return request<CryptoAssetEnvelope>("GET", `/api/v1/crypto/assets/${encodeURIComponent(id)}`, {
      signal,
    });
  },

  cryptoOhlcv(
    symbol: string,
    interval: string,
    range: string,
    signal?: AbortSignal,
  ): Promise<OhlcvEnvelope> {
    return request<OhlcvEnvelope>("GET", "/api/v1/crypto/ohlcv", {
      params: { symbol, interval, range },
      signal,
    });
  },

  cryptoQuotes(symbols: string[], signal?: AbortSignal): Promise<QuotesEnvelope> {
    return cachedCryptoQuotes(symbols, signal);
  },

  search(query: string, signal?: AbortSignal): Promise<SearchEnvelope> {
    return request<SearchEnvelope>("GET", "/api/v1/market/search", {
      params: { q: query },
      signal,
    });
  },

  health(signal?: AbortSignal): Promise<HealthEnvelope> {
    return request<HealthEnvelope>("GET", "/health", { signal });
  },

  providers(signal?: AbortSignal): Promise<ProvidersEnvelope> {
    return request<ProvidersEnvelope>("GET", "/api/v1/meta/providers", { signal });
  },

  company(symbol: string, signal?: AbortSignal): Promise<CompanyEnvelope> {
    return request<CompanyEnvelope>("GET", `/api/v1/companies/${encodeURIComponent(symbol)}`, {
      signal,
    });
  },

  companyStatements(
    symbol: string,
    period: "annual" | "quarterly",
    signal?: AbortSignal,
  ): Promise<CompanyStatementsEnvelope> {
    return request<CompanyStatementsEnvelope>(
      "GET",
      `/api/v1/companies/${encodeURIComponent(symbol)}/statements`,
      { params: { period, limit: 6 }, signal },
    );
  },

  companyCompare(
    symbols: string[],
    period: "annual" | "quarterly",
    signal?: AbortSignal,
  ): Promise<CompanyCompareEnvelope> {
    return request<CompanyCompareEnvelope>("GET", "/api/v1/companies/compare", {
      params: { symbols: symbols.join(","), period, limit: 4 },
      signal,
    });
  },

  saveCompanyResearch(
    symbols: string[],
    period: "annual" | "quarterly",
    limit = 4,
    signal?: AbortSignal,
  ): Promise<ResearchEnvelope> {
    return request<ResearchEnvelope>("POST", "/api/v1/companies/research", {
      body: { symbols, period, limit },
      signal,
    });
  },

  companyScreener(
    params: {
      min_revenue?: number;
      min_net_margin?: number;
      max_liabilities_to_equity?: number;
      min_current_ratio?: number;
      min_revenue_growth?: number;
      sort?: string;
      order?: string;
      limit?: number;
    },
    signal?: AbortSignal,
  ): Promise<CompanyScreenerEnvelope> {
    return request<CompanyScreenerEnvelope>("GET", "/api/v1/companies/screener", {
      params,
      signal,
    });
  },

  companyFilings(symbol: string, signal?: AbortSignal): Promise<CompanyFilingsEnvelope> {
    return request<CompanyFilingsEnvelope>(
      "GET",
      `/api/v1/companies/${encodeURIComponent(symbol)}/filings`,
      { params: { limit: 20 }, signal },
    );
  },

  /* ------------------------------------------------------------------ auth */

  register(email: string, password: string, displayName: string): Promise<AuthEnvelope> {
    return request<AuthEnvelope>("POST", "/api/v1/auth/register", {
      body: { email, password, display_name: displayName },
    });
  },

  login(email: string, password: string): Promise<AuthEnvelope> {
    return request<AuthEnvelope>("POST", "/api/v1/auth/login", { body: { email, password } });
  },

  logout(): Promise<AuthEnvelope> {
    return request<AuthEnvelope>("POST", "/api/v1/auth/logout");
  },

  me(signal?: AbortSignal): Promise<AuthEnvelope> {
    return request<AuthEnvelope>("GET", "/api/v1/auth/me", { signal });
  },

  /* ------------------------------------------------------------ watchlists */

  watchlists(signal?: AbortSignal): Promise<WatchlistsEnvelope> {
    return request<WatchlistsEnvelope>("GET", "/api/v1/watchlists", { signal });
  },

  replaceWatchlistItems(watchlistId: string, symbols: string[]): Promise<WatchlistEnvelope> {
    return request<WatchlistEnvelope>("PUT", `/api/v1/watchlists/${watchlistId}/items`, {
      body: { symbols },
    });
  },

  /* ---------------------------------------------------------------- research */

  researchRuns(signal?: AbortSignal): Promise<ResearchListEnvelope> {
    return request<ResearchListEnvelope>("GET", "/api/v1/research/runs", { signal });
  },

  createQuantRun(
    symbols: string[],
    interval: string,
    range: string,
    title?: string,
    question?: string,
  ): Promise<ResearchEnvelope> {
    return request<ResearchEnvelope>("POST", "/api/v1/research/runs/quant", {
      body: {
        symbols,
        interval,
        range,
        title: title || null,
        question: question || null,
      },
    });
  },

  quantLabCapabilities(signal?: AbortSignal): Promise<QuantLabCapabilitiesEnvelope> {
    return request<QuantLabCapabilitiesEnvelope>("GET", "/api/v1/research/lab/capabilities", {
      signal,
    });
  },

  createQuantLabRun(payload: QuantLabRequest): Promise<ResearchEnvelope> {
    return request<ResearchEnvelope>("POST", "/api/v1/research/runs/lab", { body: payload });
  },

  researchRun(id: string, signal?: AbortSignal): Promise<ResearchEnvelope> {
    return request<ResearchEnvelope>("GET", `/api/v1/research/runs/${id}`, { signal });
  },

  verifyResearchRun(id: string, includeLive = true): Promise<ResearchVerifyEnvelope> {
    const suffix = includeLive ? "" : "?include_live=false";
    return request<ResearchVerifyEnvelope>("POST", `/api/v1/research/runs/${id}/verify${suffix}`);
  },

  /* -------------------------------------------------------------- api keys */

  apiKeys(signal?: AbortSignal): Promise<ApiKeysEnvelope> {
    return request<ApiKeysEnvelope>("GET", "/api/v1/api-keys", { signal });
  },

  createApiKey(
    name: string,
    scopes: string[],
    expiresInDays?: number | null,
  ): Promise<ApiKeySecretEnvelope> {
    return request<ApiKeySecretEnvelope>("POST", "/api/v1/api-keys", {
      body: { name, scopes, expires_in_days: expiresInDays ?? null },
    });
  },

  revokeApiKey(id: string): Promise<ApiKeysEnvelope> {
    return request<ApiKeysEnvelope>("DELETE", `/api/v1/api-keys/${id}`);
  },

  /* ----------------------------------------------------------------- admin */

  adminOverview(signal?: AbortSignal): Promise<AdminOverviewEnvelope> {
    return request<AdminOverviewEnvelope>("GET", "/api/v1/admin/overview", { signal });
  },

  adminUsers(signal?: AbortSignal): Promise<AdminUsersEnvelope> {
    return request<AdminUsersEnvelope>("GET", "/api/v1/admin/users", { signal });
  },

  adminUpdateUser(
    id: string,
    patch: { role?: string; is_active?: boolean },
  ): Promise<{ data: { user: AdminUser }; meta: Record<string, unknown> }> {
    return request<{ data: { user: AdminUser }; meta: Record<string, unknown> }>(
      "PATCH",
      `/api/v1/admin/users/${id}`,
      { body: patch },
    );
  },

  adminFetches(signal?: AbortSignal): Promise<AdminFetchesEnvelope> {
    return request<AdminFetchesEnvelope>("GET", "/api/v1/admin/fetches", { signal });
  },

  adminMainnetAuthorizations(
    includeRevoked = false,
    signal?: AbortSignal,
  ): Promise<MainnetAuthorizationsEnvelope> {
    return request<MainnetAuthorizationsEnvelope>("GET", "/api/v1/admin/mainnet-authorizations", {
      params: { include_revoked: String(includeRevoked) },
      signal,
    });
  },

  adminGrantMainnetAuthorization(payload: {
    user_id: string;
    acknowledged_gates: string[];
    note?: string;
  }): Promise<{ data: { authorization: MainnetAuthorizationRecord }; meta: Record<string, unknown> }> {
    return request<{ data: { authorization: MainnetAuthorizationRecord }; meta: Record<string, unknown> }>(
      "POST",
      "/api/v1/admin/mainnet-authorizations",
      { body: payload },
    );
  },

  adminRevokeMainnetAuthorization(
    id: string,
  ): Promise<{ data: { authorization: MainnetAuthorizationRecord }; meta: Record<string, unknown> }> {
    return request<{ data: { authorization: MainnetAuthorizationRecord }; meta: Record<string, unknown> }>(
      "DELETE",
      `/api/v1/admin/mainnet-authorizations/${id}`,
    );
  },

  adminAudit(
    limit = 20,
    offset = 0,
    signal?: AbortSignal,
  ): Promise<AdminAuditEnvelope> {
    return request<AdminAuditEnvelope>("GET", "/api/v1/admin/audit", {
      params: { limit, offset },
      signal,
    });
  },

  /* ---------------------------------------------------------------- alerts */

  alerts(signal?: AbortSignal): Promise<AlertsEnvelope> {
    return request<AlertsEnvelope>("GET", "/api/v1/alerts", { signal });
  },

  alertEvents(signal?: AbortSignal): Promise<AlertEventsEnvelope> {
    return request<AlertEventsEnvelope>("GET", "/api/v1/alerts/events", { signal });
  },

  createAlert(
    symbol: string,
    kind: AlertKind,
    threshold: number,
    cooldownS: number,
  ): Promise<AlertEnvelope> {
    return request<AlertEnvelope>("POST", "/api/v1/alerts", {
      body: { symbol, kind, threshold, cooldown_s: cooldownS },
    });
  },

  updateAlert(
    id: string,
    patch: { threshold?: number; cooldown_s?: number; is_active?: boolean },
  ): Promise<AlertEnvelope> {
    return request<AlertEnvelope>("PUT", `/api/v1/alerts/${id}`, { body: patch });
  },

  deleteAlert(id: string): Promise<AlertDeleteEnvelope> {
    return request<AlertDeleteEnvelope>("DELETE", `/api/v1/alerts/${id}`);
  },

  /* ------------------------------------------------------------ workspaces */

  workspaces(signal?: AbortSignal): Promise<WorkspacesEnvelope> {
    return request<WorkspacesEnvelope>("GET", "/api/v1/workspaces", { signal });
  },

  createWorkspace(name: string, layout: Record<string, unknown>): Promise<WorkspaceEnvelope> {
    return request<WorkspaceEnvelope>("POST", "/api/v1/workspaces", {
      body: { name, layout },
    });
  },

  updateWorkspace(
    id: string,
    patch: { name?: string; layout?: Record<string, unknown> },
  ): Promise<WorkspaceEnvelope> {
    return request<WorkspaceEnvelope>("PUT", `/api/v1/workspaces/${id}`, { body: patch });
  },

  deleteWorkspace(id: string): Promise<WorkspacesEnvelope> {
    return request<WorkspacesEnvelope>("DELETE", `/api/v1/workspaces/${id}`);
  },

  /* --------------------------------------------------- wallet connectivity */

  createWalletChallenge(address: string, chainId: number): Promise<WalletChallengeEnvelope> {
    return request<WalletChallengeEnvelope>("POST", "/api/v1/wallets/challenges", {
      body: { address, chain_id: chainId },
    });
  },

  linkWallet(
    challengeId: string,
    address: string,
    signature: string,
    label: string | null,
  ): Promise<WalletEnvelope> {
    return request<WalletEnvelope>("POST", "/api/v1/wallets", {
      body: {
        challenge_id: challengeId,
        address,
        signature,
        ...(label ? { label } : {}),
      },
    });
  },

  wallets(includeRevoked = false, signal?: AbortSignal): Promise<WalletsEnvelope> {
    return request<WalletsEnvelope>("GET", "/api/v1/wallets", {
      params: { include_revoked: String(includeRevoked) },
      signal,
    });
  },

  revokeWallet(id: string): Promise<WalletEnvelope> {
    return request<WalletEnvelope>("DELETE", `/api/v1/wallets/${id}`);
  },

  /* --------------------------------------------------------- fiat on-ramp */

  onrampConfig(signal?: AbortSignal): Promise<OnrampConfigEnvelope> {
    return request<OnrampConfigEnvelope>("GET", "/api/v1/onramp/config", { signal });
  },

  createOnrampSession(
    address: string,
    network: string,
    asset: string,
  ): Promise<OnrampSessionEnvelope> {
    return request<OnrampSessionEnvelope>("POST", "/api/v1/onramp/sessions", {
      body: { address, network, asset },
    });
  },

  /* ------------------------------------------------------------- execution */

  executionCapabilities(signal?: AbortSignal): Promise<ExecutionCapabilitiesEnvelope> {
    return request<ExecutionCapabilitiesEnvelope>("GET", "/api/v1/execution/capabilities", {
      signal,
    });
  },

  venueMid(
    symbol: string,
    network: "testnet" | "mainnet" = "testnet",
    signal?: AbortSignal,
  ): Promise<VenueMidEnvelope> {
    return request<VenueMidEnvelope>(
      "GET",
      `/api/v1/execution/venues/hyperliquid/${network}/mid`,
      { params: { symbol }, signal },
    );
  },

  mainnetAuthorization(signal?: AbortSignal): Promise<MainnetAuthorizationEnvelope> {
    return request<MainnetAuthorizationEnvelope>("GET", "/api/v1/execution/mainnet-authorization", {
      signal,
    });
  },

  venueAccount(
    walletLinkId: string,
    network: "testnet" | "mainnet",
    signal?: AbortSignal,
  ): Promise<VenueAccountEnvelope> {
    return request<VenueAccountEnvelope>("GET", "/api/v1/execution/account", {
      params: { wallet_link_id: walletLinkId, network },
      signal,
    });
  },

  createOrderIntent(payload: CreateOrderIntentRequest): Promise<OrderIntentEnvelope> {
    return request<OrderIntentEnvelope>("POST", "/api/v1/execution/order-intents", {
      body: payload,
    });
  },

  orderIntents(limit = 25, signal?: AbortSignal): Promise<OrderIntentsEnvelope> {
    return request<OrderIntentsEnvelope>("GET", "/api/v1/execution/order-intents", {
      params: { limit },
      signal,
    });
  },

  orderIntent(id: string, signal?: AbortSignal): Promise<OrderIntentEnvelope> {
    return request<OrderIntentEnvelope>(
      "GET",
      `/api/v1/execution/order-intents/${encodeURIComponent(id)}`,
      { signal },
    );
  },

  submitOrderIntent(
    id: string,
    outcome: "ok" | "error" | "unknown",
    venueResponse: Record<string, unknown>,
  ): Promise<OrderIntentEnvelope> {
    return request<OrderIntentEnvelope>(
      "POST",
      `/api/v1/execution/order-intents/${encodeURIComponent(id)}/submission`,
      { body: { outcome, venue_response: venueResponse } },
    );
  },

  cancelOrderIntent(id: string): Promise<OrderIntentEnvelope> {
    return request<OrderIntentEnvelope>(
      "POST",
      `/api/v1/execution/order-intents/${encodeURIComponent(id)}/cancel`,
    );
  },

  venueCancelOrderIntent(
    id: string,
    outcome: "ok" | "error" | "unknown",
    venueResponse: Record<string, unknown>,
  ): Promise<OrderIntentEnvelope> {
    return request<OrderIntentEnvelope>(
      "POST",
      `/api/v1/execution/order-intents/${encodeURIComponent(id)}/venue-cancel`,
      { body: { outcome, venue_response: venueResponse } },
    );
  },

  reconcileOrderIntent(id: string): Promise<OrderIntentEnvelope> {
    return request<OrderIntentEnvelope>(
      "POST",
      `/api/v1/execution/order-intents/${encodeURIComponent(id)}/reconcile`,
    );
  },
};

export const apiBase = API_BASE || "same-origin";
