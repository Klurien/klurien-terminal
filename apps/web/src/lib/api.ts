import type {
  ApiErrorBody,
  HealthEnvelope,
  OhlcvEnvelope,
  QuotesEnvelope,
  QuoteEnvelope,
  SearchEnvelope,
} from "./types";

const API_BASE =
  process.env.NEXT_PUBLIC_KLURIEN_API?.replace(/\/$/, "") ?? "http://127.0.0.1:8000";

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
  const url = new URL(`${API_BASE}${path}`);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== "") {
        url.searchParams.set(key, String(value));
      }
    }
  }
  return url.toString();
}

async function getJson<T>(
  path: string,
  params?: Record<string, string | number | undefined>,
  signal?: AbortSignal,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(buildUrl(path, params), {
      signal,
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    throw new ApiError(
      `Cannot reach the Klurien API at ${API_BASE}. Start the backend or check NEXT_PUBLIC_KLURIEN_API.`,
      "network_error",
      0,
    );
  }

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

export const api = {
  ohlcv(
    symbol: string,
    interval: string,
    range: string,
    signal?: AbortSignal,
  ): Promise<OhlcvEnvelope> {
    return getJson<OhlcvEnvelope>("/api/v1/market/ohlcv", { symbol, interval, range }, signal);
  },

  quote(symbol: string, signal?: AbortSignal): Promise<QuoteEnvelope> {
    return getJson<QuoteEnvelope>("/api/v1/market/quote", { symbol }, signal);
  },

  quotes(symbols: string[], signal?: AbortSignal): Promise<QuotesEnvelope> {
    return getJson<QuotesEnvelope>(
      "/api/v1/market/quotes",
      { symbols: symbols.join(",") },
      signal,
    );
  },

  search(query: string, signal?: AbortSignal): Promise<SearchEnvelope> {
    return getJson<SearchEnvelope>("/api/v1/market/search", { q: query }, signal);
  },

  health(signal?: AbortSignal): Promise<HealthEnvelope> {
    return getJson<HealthEnvelope>("/health", undefined, signal);
  },
};

export const apiBase = API_BASE;
