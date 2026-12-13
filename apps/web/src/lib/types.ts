export type AssetClass =
  | "equity"
  | "etf"
  | "index"
  | "fx"
  | "commodity"
  | "crypto"
  | "fixed_income"
  | "derivative";

export type BarTime = string | number;

export interface Bar {
  time: BarTime;
  open: number;
  high: number;
  low: number;
  close: number;
  adj_close: number | null;
  volume: number | null;
}

export interface InstrumentRef {
  symbol: string;
  name: string;
  asset_class: AssetClass | null;
  exchange: string | null;
  currency: string;
  units: string;
  in_catalog: boolean;
}

export interface LicenseInfo {
  name: string;
  redistribution: string;
  terms_url: string;
  attribution?: string | null;
  note?: string | null;
}

export interface Quality {
  status: "ok" | "degraded" | "partial" | "error" | string;
  rows?: number;
  excluded_rows?: number;
  duplicate_rows?: number;
  checks?: string[];
  warnings?: string[];
}

export interface ProvenanceMeta {
  provider: string;
  provider_name: string;
  dataset: string;
  retrieved_at: string;
  served_at?: string | null;
  observation_start?: string | null;
  observation_end?: string | null;
  frequency: string;
  update_frequency: string;
  delay: string;
  is_live: boolean;
  cache: string;
  quality: Quality;
  warnings: string[];
  license: LicenseInfo;
  instrument: InstrumentRef;
  currency: string;
  units: string;
  price_adjustment?: string;
  bar_time_format?: "business_day" | "epoch_seconds";
  market_time?: string | null;
  market_time_precision?: "date" | "timestamp" | null;
  provider_homepage?: string;
  [key: string]: unknown;
}

export interface OhlcvData {
  symbol: string;
  interval: string;
  range: string;
  bars: Bar[];
}

export interface OhlcvEnvelope {
  data: OhlcvData;
  meta: ProvenanceMeta;
}

export interface QuoteData {
  symbol: string;
  price: number;
  previous_close: number | null;
  change: number | null;
  change_pct: number | null;
  currency: string;
  exchange: string | null;
  instrument_type: string | null;
  market_time: string | null;
}

export interface QuoteEnvelope {
  data: QuoteData;
  meta: ProvenanceMeta;
}

export interface QuoteError {
  symbol: string;
  code: string;
  message: string;
}

export interface QuotesEnvelope {
  data: {
    quotes: QuoteEnvelope[];
    errors: QuoteError[];
  };
  meta: {
    dataset: string;
    requested: number;
    returned: number;
    failed: number;
    providers: string[];
    retrieved_at: string;
    is_live: boolean;
    quality: Quality;
    warnings: string[];
  };
}

export interface SearchHit {
  symbol: string;
  name: string;
  asset_class: AssetClass;
  exchange: string | null;
  currency: string | null;
  units: string;
  provider: string;
  in_catalog: boolean;
  score: number | null;
}

export interface SearchEnvelope {
  data: { results: SearchHit[] };
  meta: {
    query: string;
    local_count: number;
    external_count: number;
    retrieved_at: string;
    warnings: string[];
  };
}

export interface ProviderHealth {
  provider: string;
  status: "ok" | "degraded" | "error" | "not_configured";
  latency_ms: number | null;
  detail: string | null;
  checked_at: string;
}

export interface HealthEnvelope {
  data: {
    status: "ok" | "degraded";
    service: { name: string; version: string; env: string; uptime_s: number };
    checks: {
      database: { status: string; latency_ms: number; detail?: string };
      cache: { status: string; backend: string; latency_ms?: number; entries?: number };
      providers: ProviderHealth[];
    };
    time: string;
  };
}

export interface ApiErrorBody {
  error?: { code?: string; message?: string; detail?: string | null };
  request_id?: string;
}
