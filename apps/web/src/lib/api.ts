import type {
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
  OhlcvEnvelope,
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
  TestnetMidEnvelope,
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
    throw new ApiError(
      body?.error?.message ?? `API request failed with HTTP ${response.status}.`,
      body?.error?.code ?? "http_error",
      response.status,
      body?.error?.detail,
    );
  }
  return (await response.json()) as T;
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
  let response: Response;
  try {
    response = await fetch(buildUrl(path, options.params), {
      method,
      signal: options.signal,
      // Session cookies are httpOnly; the browser attaches them here.
      credentials: "include",
      headers: {
        Accept: "application/json",
        ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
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
  return readJson<T>(response);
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
    return request<QuotesEnvelope>("GET", "/api/v1/market/quotes", {
      params: { symbols: symbols.join(",") },
      signal,
    });
  },

  cryptoCatalog(signal?: AbortSignal): Promise<CryptoCatalogEnvelope> {
    return request<CryptoCatalogEnvelope>("GET", "/api/v1/market/crypto/catalog", { signal });
  },

  cryptoOverview(signal?: AbortSignal): Promise<CryptoOverviewEnvelope> {
    return request<CryptoOverviewEnvelope>("GET", "/api/v1/crypto/overview", { signal });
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
    return request<QuotesEnvelope>("GET", "/api/v1/crypto/quotes", {
      params: { symbols: symbols.join(",") },
      signal,
    });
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

  /* ------------------------------------------------------------- execution */

  executionCapabilities(signal?: AbortSignal): Promise<ExecutionCapabilitiesEnvelope> {
    return request<ExecutionCapabilitiesEnvelope>("GET", "/api/v1/execution/capabilities", {
      signal,
    });
  },

  testnetMid(symbol: string, signal?: AbortSignal): Promise<TestnetMidEnvelope> {
    return request<TestnetMidEnvelope>("GET", "/api/v1/execution/venues/hyperliquid/testnet/mid", {
      params: { symbol },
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

  reconcileOrderIntent(id: string): Promise<OrderIntentEnvelope> {
    return request<OrderIntentEnvelope>(
      "POST",
      `/api/v1/execution/order-intents/${encodeURIComponent(id)}/reconcile`,
    );
  },
};

export const apiBase = API_BASE || "same-origin";
