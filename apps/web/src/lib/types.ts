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
  isin?: string | null;
  figi?: string | null;
  cusip?: string | null;
  country?: string | null;
  timezone?: string | null;
  trading_calendar?: string | null;
  instrument_type?: string | null;
  data_status?: string;
  data_status_note?: string | null;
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
      /** Per-provider last attempt/success, keyed by provider id. */
      data_freshness?: Record<string, ProviderFreshness>;
    };
    time: string;
  };
}

export interface ApiErrorBody {
  error?: { code?: string; message?: string; detail?: string | null };
  request_id?: string;
}

/* ------------------------------------------------------------------ identity */

export interface User {
  id: string;
  email: string;
  display_name: string;
  role: string;
  created_at: string;
}

export interface AuthEnvelope {
  data: {
    authenticated: boolean;
    user: User | null;
    session_expires_at: string | null;
  };
  meta: Record<string, unknown>;
}

/* ---------------------------------------------------------------- watchlists */

export interface WatchlistRecord {
  id: string;
  name: string;
  is_default: boolean;
  symbols: string[];
  updated_at: string;
}

export interface WatchlistsEnvelope {
  data: { watchlists: WatchlistRecord[] };
  meta: { count: number; served_at: string };
}

export interface WatchlistEnvelope {
  data: WatchlistRecord;
  meta: { served_at: string };
}

/* ------------------------------------------------------------------ workspace */

export interface WorkspaceRecord {
  id: string;
  name: string;
  layout: Record<string, unknown>;
  is_default: boolean;
  updated_at: string;
}

export interface WorkspacesEnvelope {
  data: { workspaces: WorkspaceRecord[] };
  meta: { count: number; served_at: string };
}

export interface WorkspaceEnvelope {
  data: WorkspaceRecord;
  meta: { served_at: string };
}

/* ------------------------------------------------------------------ companies */

export interface CompanyProfile {
  symbol: string;
  cik: string;
  name: string;
  tickers: string[];
  exchanges: string[];
  sic: string | null;
  sic_description: string | null;
  state_of_incorporation: string | null;
  fiscal_year_end: string | null;
  category: string | null;
  entity_type: string | null;
  website: string | null;
  latest_filing: { form: string; filed_date: string; description: string | null } | null;
}

export interface CompanyEnvelope {
  data: { profile: CompanyProfile };
  meta: ProvenanceMeta;
}

export interface CompanyMetricRow {
  period_end: string;
  value: number;
  sec_fy?: number | null;
  sec_fp?: string | null;
  form?: string | null;
  filed?: string | null;
  frame?: string | null;
}

export interface CompanyRatioDefinition {
  id: string;
  label: string;
  formula: string;
  unit: "ratio" | "multiple";
  requires: string[];
  requires_prior?: boolean;
}

export interface CompanyRatioInput {
  metric: string;
  value: number;
  concept: string;
  period_end: string;
  form: string | null;
  filed: string | null;
  sec_fy: number | null;
  sec_fp: string | null;
  relationship: "current_period" | "prior_period";
}

export interface CompanyRatioCell {
  value: number | null;
  status: "ok" | "missing_inputs" | "undefined" | "not_meaningful";
  formula: string;
  unit: "ratio" | "multiple";
  inputs: CompanyRatioInput[];
  missing: string[];
  note: string | null;
}

export interface CompanyRatioEngine {
  version: string;
  basis: string;
  definitions: CompanyRatioDefinition[];
  periods: Array<{ period_end: string; ratios: Record<string, CompanyRatioCell> }>;
  coverage: {
    ok: number;
    missing_inputs: number;
    undefined: number;
    not_meaningful: number;
    total: number;
    available: number;
  };
  notes: string[];
}

export interface CompanyStatementsEnvelope {
  data: {
    cik: string;
    company: string;
    period: "annual" | "quarterly";
    entity_name: string | null;
    metrics: Record<string, { concept: string; unit: string; rows: CompanyMetricRow[] }>;
    periods: string[];
    table: Array<Record<string, number | string | null>>;
    coverage: Record<string, number>;
    notes: string[];
    ratio_engine: CompanyRatioEngine;
  };
  meta: ProvenanceMeta;
}

export interface CompanyComparisonRecord {
  symbol: string;
  name: string;
  cik: string;
  fiscal_year_end: string | null;
  latest_period: string | null;
  latest_period_start: string | null;
  latest_period_days: number | null;
  periods: Array<string | null>;
  metrics: Record<string, number | null>;
  reporting_units: string[];
  ratios: Record<string, CompanyRatioCell>;
  source: {
    provider: string | null;
    provider_name: string | null;
    content_hash: string | null;
    retrieved_at: string | null;
    source_url: string | null;
    quality: Quality | null;
    license: LicenseInfo | null;
  };
}

export interface CompanyCompareEnvelope {
  data: {
    period: "annual" | "quarterly";
    limit: number;
    requested: string[];
    companies: CompanyComparisonRecord[];
    errors: Array<{ symbol: string; code: string; message: string }>;
    comparability: {
      status: "same_period" | "different_periods" | "unknown";
      period_ends: string[];
      span_days: number | null;
      latest_period: string | null;
      warning: string | null;
      period_basis: "annual" | "quarterly";
      fiscal_year_ends: Record<string, string>;
      fiscal_year_end_status: "same" | "different" | "unknown";
      period_lengths_days: Record<string, number>;
      period_length_status: "same_within_10_days" | "different" | "unknown";
      currency: {
        display: string;
        reported_units: Record<string, string[]>;
        status: string;
      };
      accounting_standard: string;
      accounting_standard_note: string;
      restatements: Array<{
        symbol: string;
        metric: string;
        period_end: string;
        revisions: number;
        latest_filed: string | null;
      }>;
      restatement_policy: string;
      warnings: string[];
    };
  };
  meta: ProvenanceMeta;
}

export interface CompanyScreenerRow {
  symbol: string;
  name: string;
  cik: string;
  latest_period: string | null;
  metrics: Record<string, number | null>;
  ratios: Record<string, { value: number | null; status: string }>;
  missing: Array<{ field: string; reason: string }>;
  source: {
    provider: string;
    snapshot_id: number;
    content_hash: string;
    retrieved_at: string;
    source_url: string;
  };
}

export interface CompanyScreenerEnvelope {
  data: {
    universe: {
      company_count: number;
      last_ingestion_at: string | null;
      source: string;
      coverage_statement: string;
      supported_metrics: string[];
      supported_ratios: string[];
    };
    filters: Record<string, string | number | null>;
    matched: number;
    returned: number;
    excluded: { no_statements: number; missing_inputs: number; outside_filters: number };
    rows: CompanyScreenerRow[];
    errors: Array<{ symbol: string; code: string; message: string }>;
  };
  meta: ProvenanceMeta;
}

export interface CompanyFilingRecord {
  accession_number: string;
  form: string;
  filed_date: string;
  report_date: string | null;
  description: string | null;
  primary_document: string | null;
  url: string;
}

export interface CompanyFilingsEnvelope {
  data: { cik: string; filings: CompanyFilingRecord[] };
  meta: ProvenanceMeta;
}

/* ------------------------------------------------------------------- research */

export interface ResearchSource {
  label: string;
  source_type: string;
  provider: string | null;
  reference: string | null;
  content_hash: string | null;
  retrieved_at: string | null;
  bar_set_id: number | null;
}

export interface QuantSymbolMetrics {
  observations: number;
  start: string | null;
  end: string | null;
  start_close: number | null;
  end_close: number | null;
  cumulative_return: number | null;
  annualized_volatility: number | null;
  sharpe_rf0: number | null;
  max_drawdown: number | null;
  mean_daily_return: number | null;
  downside_deviation?: number | null;
  sortino_rf0?: number | null;
  historical_var_95?: number | null;
  historical_cvar_95?: number | null;
  win_rate?: number | null;
  best_day?: number | null;
  worst_day?: number | null;
  max_drawdown_duration_days?: number | null;
}

export interface QuantResult {
  engine: string;
  engine_version: string;
  assumptions: Record<string, unknown>;
  calculations: Array<{ name: string; formula: string; unit: string }>;
  symbols: Record<string, QuantSymbolMetrics>;
  correlations: Array<{ a: string; b: string; observations: number; correlation: number | null }>;
}

export interface CryptoCatalogVenue {
  symbol: string;
  quote: string;
}

export interface CryptoCatalogAsset {
  symbol: string;
  base: string;
  venues: Record<string, CryptoCatalogVenue>;
}

export interface CryptoCatalogEnvelope {
  data: { assets: CryptoCatalogAsset[] };
  meta: {
    count: number;
    sources: Record<string, { status: string; markets: number }>;
    retrieved_at: string;
    cache: string;
    warnings: string[];
    license_note: string;
    [key: string]: unknown;
  };
}

export interface CryptoGlobalStats {
  market_cap_usd: number | null;
  volume_24h_usd: number | null;
  market_cap_change_24h_pct: number | null;
  btc_dominance: number | null;
  eth_dominance: number | null;
  active_cryptocurrencies: number | null;
  markets: number | null;
  updated_at: number | null;
}

export interface CryptoMarketRow {
  id: string | null;
  symbol: string | null;
  name: string | null;
  image: string | null;
  current_price: number | null;
  market_cap: number | null;
  market_cap_rank: number | null;
  fully_diluted_valuation: number | null;
  total_volume: number | null;
  high_24h: number | null;
  low_24h: number | null;
  price_change_24h: number | null;
  price_change_pct_1h: number | null;
  price_change_pct_24h: number | null;
  price_change_pct_7d: number | null;
  price_change_pct_30d: number | null;
  market_cap_change_pct_24h: number | null;
  circulating_supply: number | null;
  total_supply: number | null;
  max_supply: number | null;
  ath: number | null;
  atl: number | null;
  last_updated: string | null;
  sparkline_7d: number[];
}

export interface CryptoTrendingAsset {
  id: string | null;
  coin_id: string | null;
  name: string | null;
  symbol: string | null;
  market_cap_rank: number | null;
  thumb: string | null;
  small: string | null;
  large: string | null;
  slug: string | null;
  price_btc: number | null;
  score: number | null;
}

export interface CryptoOverviewEnvelope {
  data: {
    global: CryptoGlobalStats;
    trending: CryptoTrendingAsset[];
    markets: CryptoMarketRow[];
  };
  meta: ProvenanceMeta;
}

export interface CryptoMarketsEnvelope {
  data: {
    page: number;
    per_page: number;
    order: string;
    markets: CryptoMarketRow[];
  };
  meta: ProvenanceMeta;
}

export interface CryptoCategory {
  id: string | null;
  name: string | null;
  market_cap: number | null;
  market_cap_change_24h: number | null;
  volume_24h: number | null;
  top_3_coins: string[];
  updated_at: string | null;
}

export interface CryptoCategoriesEnvelope {
  data: { categories: CryptoCategory[] };
  meta: ProvenanceMeta;
}

export interface CryptoAssetDetail {
  id: string | null;
  symbol: string | null;
  name: string | null;
  image: string | null;
  market_cap_rank: number | null;
  categories: string[];
  description: string | null;
  links: {
    homepage: string | null;
    whitepaper: string | null;
    blockchain_site: string | null;
    subreddit: string | null;
    twitter: string | null;
  };
  market: {
    current_price: number | null;
    market_cap: number | null;
    total_volume: number | null;
    ath: number | null;
    atl: number | null;
    circulating_supply: number | null;
    total_supply: number | null;
    max_supply: number | null;
    price_change_pct_1h: number | null;
    price_change_pct_24h: number | null;
    price_change_pct_7d: number | null;
    price_change_pct_30d: number | null;
    price_change_pct_1y: number | null;
    last_updated: string | null;
  };
  sparkline_7d: number[];
}

export interface CryptoAssetEnvelope {
  data: CryptoAssetDetail;
  meta: ProvenanceMeta;
}

export interface QuantLabSummaryItem {
  label: string;
  value: string | number | boolean | null;
  format: string;
  tone: string;
}

export interface QuantLabTableColumn {
  key: string;
  label: string;
  format: string;
}

export interface QuantLabTableRow {
  [key: string]: unknown;
  format?: string;
}

export interface QuantLabTable {
  title: string;
  columns: QuantLabTableColumn[];
  rows: QuantLabTableRow[];
}

export interface QuantLabSeriesPoint {
  date: string;
  group?: string;
  value: number;
}

export interface QuantLabSeries {
  title: string;
  points: QuantLabSeriesPoint[];
}

export interface QuantLabResult {
  engine: string;
  engine_version: string;
  analysis: string;
  symbols: string[];
  params: Record<string, unknown>;
  summary: QuantLabSummaryItem[];
  tables: QuantLabTable[];
  series: QuantLabSeries[];
  warnings: string[];
  assumptions: Record<string, unknown>;
  calculations: Array<{ name: string; formula: string; unit: string }>;
}

export interface QuantLabCapabilities {
  analyses: string[];
  strategies: string[];
  ranges: string[];
  max_symbols: number;
  engine_version: string;
  limitations: string[];
}

export interface QuantLabCapabilitiesEnvelope {
  data: QuantLabCapabilities;
  meta: Record<string, unknown>;
}

export interface QuantLabRequest {
  analysis: string;
  symbols: string[];
  range: string;
  title?: string | null;
  question?: string | null;
  params: Record<string, unknown>;
}

export interface CompanyReportRunResult {
  mode: "single_company" | "comparison";
  period: "annual" | "quarterly";
  limit: number;
  companies: Array<{
    symbol: string;
    name: string | null;
    cik: string | null;
    fiscal_year_end?: string | null;
    latest_period: string | null;
    latest_period_days?: number | null;
    reporting_units?: string[];
    source: {
      provider?: string | null;
      provider_name?: string | null;
      content_hash?: string | null;
      retrieved_at?: string | null;
      source_url?: string | null;
    };
  }>;
  comparability: CompanyCompareEnvelope["data"]["comparability"];
  ratio_engine: { version: string; definitions: CompanyRatioDefinition[] };
  warnings: string[];
}

export interface ResearchRun {
  id: string;
  kind: string;
  title: string;
  question: string | null;
  status: string;
  engine: string;
  engine_version: string;
  model: { provider: string | null; name: string | null; prompt_version: string | null };
  assumptions: Record<string, unknown>;
  inputs: {
    symbols?: string[];
    interval?: string;
    range?: string;
    analysis?: string;
    params?: Record<string, unknown>;
    [key: string]: unknown;
  };
  dataset_hashes: string[];
  calculations: unknown[];
  result: QuantResult | QuantLabResult | CompanyReportRunResult | null;
  result_hash: string;
  report_markdown: string | null;
  created_at: string;
  verification: {
    status: string | null;
    verified_at: string | null;
    hash: string | null;
    detail: ResearchVerificationDetail | null;
  };
  sources: ResearchSource[];
}

export interface ResearchEnvelope {
  data: { run: ResearchRun };
  meta: Record<string, unknown>;
}

export interface ResearchListEnvelope {
  data: { runs: ResearchRun[] };
  meta: { count: number; limit: number; offset: number; served_at: string };
}

export interface ResearchDatasetCheck {
  symbol: string;
  bar_set_id: number | null;
  expected: string | null;
  actual: string | null;
  match: boolean;
  provider?: string | null;
  observations?: number | null;
  retrieved_at?: string | null;
  detail?: string | null;
}

export interface ResearchReplay {
  status: string;
  engine_version?: string;
  expected_result_hash?: string;
  recomputed_result_hash?: string | null;
  datasets: ResearchDatasetCheck[];
  detail?: string | null;
}

export interface ResearchLiveCheck {
  status: string;
  recomputed_result_hash?: string | null;
  datasets: ResearchDatasetCheck[];
  detail?: string | null;
}

export interface ResearchVerificationDetail {
  mode: "snapshot+live" | "snapshot" | string;
  snapshot: ResearchReplay;
  live: ResearchLiveCheck;
}

export interface ResearchVerification {
  status: string;
  checked_at: string;
  mode?: string;
  expected_result_hash?: string;
  recomputed_result_hash?: string | null;
  dataset_checks?: ResearchDatasetCheck[];
  dataset_hashes?: string[];
  snapshot?: ResearchReplay;
  live?: ResearchLiveCheck;
  integrity?: {
    status: string;
    mode: string;
    expected_result_hash: string;
    recomputed_result_hash: string;
    sources: Array<{
      label: string;
      reference: string | null;
      content_hash: string | null;
      retrieved_at: string | null;
      hash_recorded_in_dataset: boolean;
    }>;
    missing_source_hashes: string[];
    note: string;
  };
  detail?: string | null;
}

export interface ResearchVerifyEnvelope {
  data: { run: ResearchRun; verification: ResearchVerification };
  meta: Record<string, unknown>;
}

/* ------------------------------------------------------------------- api keys */

export interface ApiKeyRecord {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
}

export interface ApiKeysEnvelope {
  data: { api_keys: ApiKeyRecord[] };
  meta: { count: number; note?: string; served_at: string };
}

export interface ApiKeySecretEnvelope {
  data: { api_key: ApiKeyRecord; secret: string };
  meta: { shown_once: boolean; usage: string; served_at: string };
}

export interface AdminUser {
  id: string;
  email: string;
  display_name: string;
  role: string;
  is_active: boolean;
  created_at: string;
}

export interface AdminOverviewEnvelope {
  data: {
    users: { total: number; active: number; admins: number };
    sessions: { active: number };
    user_state: { watchlists: number; workspaces: number; api_keys_active: number };
    intelligence: { alerts: number; alerts_active: number; alert_events: number };
    market_data: {
      bar_sets: number;
      price_bars: number;
      provider_fetches_24h: { ok: number; error: number };
    };
    audit: { events: number };
    database_size_bytes: number;
  };
  meta: { generated_at: string; source: string; window: string };
}

export interface AdminAuditEvent {
  id: number;
  actor_email: string;
  actor_user_id: string | null;
  action: string;
  target_user_id: string | null;
  target_email: string | null;
  payload: Record<string, unknown>;
  request_id: string | null;
  created_at: string;
}

export interface AdminAuditEnvelope {
  data: { events: AdminAuditEvent[] };
  meta: {
    total: number;
    limit: number;
    offset: number;
    append_only: boolean;
    served_at: string;
  };
}

export interface AdminUsersEnvelope {
  data: { users: AdminUser[] };
  meta: { total: number; limit: number; offset: number };
}

export interface AdminFetchRecord {
  id: number;
  provider: string;
  dataset: string;
  symbol: string | null;
  status: string;
  latency_ms: number | null;
  error_code: string | null;
  requested_at: string | null;
}

export interface AdminFetchesEnvelope {
  data: { fetches: AdminFetchRecord[] };
  meta: { count: number; limit: number; status: string | null };
}

export interface MainnetAuthorizationRecord {
  id: string;
  user_id: string;
  user_email: string | null;
  scope: string;
  acknowledged_gates: string[];
  note: string | null;
  created_by: string | null;
  authorized_at: string;
  revoked_at: string | null;
}

export interface MainnetAuthorizationsEnvelope {
  data: { authorizations: MainnetAuthorizationRecord[] };
  meta: Record<string, unknown>;
}

/* --------------------------------------------------------------------- alerts */

export type AlertKind =
  | "price_above"
  | "price_below"
  | "pct_change_above"
  | "pct_change_below";

export interface AlertRecord {
  id: string;
  symbol: string;
  kind: AlertKind;
  threshold: number;
  cooldown_s: number;
  is_active: boolean;
  last_triggered_at: string | null;
  created_at: string;
}

export interface AlertEventRecord {
  id: number;
  alert_id: string;
  symbol: string;
  kind: AlertKind;
  triggered_at: string;
  observed_value: number | null;
  quote_price: number | null;
  change_pct: number | null;
  provider: string | null;
  message: string;
  delivered: boolean;
}

export interface AlertsEnvelope {
  data: { alerts: AlertRecord[] };
  meta: {
    count: number;
    evaluation: string;
    delivery: string;
    scheduler_enabled: boolean;
    interval_s: number;
    served_at: string;
  };
}

export interface AlertEnvelope {
  data: { alert: AlertRecord };
  meta: { served_at: string };
}

export interface AlertDeleteEnvelope {
  data: { deleted: string };
  meta: { served_at: string };
}

export interface AlertEventsEnvelope {
  data: { events: AlertEventRecord[] };
  meta: { count: number; delivery: string; note: string; served_at: string };
}

/* --------------------------------------------------------------- data center */

export interface ProviderCapabilities {
  asset_classes: string[];
  intervals: string[];
  realtime: string;
  authentication: string;
  redistribution: string;
  historical_depth: string;
  notes: string[];
}

export interface ProviderFreshness {
  status: "fresh" | "stale" | "unknown" | string;
  last_attempt_at: string | null;
  last_attempt_status: string | null;
  last_success_at: string | null;
  age_s: number | null;
  stale_after_s?: number;
  latency_ms: number | null;
  last_error_code: string | null;
}

export interface ProviderDirectoryEntry {
  id: string;
  name: string;
  datasets: string[];
  homepage: string;
  delay_policy: string;
  capabilities: ProviderCapabilities;
  license: LicenseInfo;
  freshness: ProviderFreshness;
  health: ProviderHealth | null;
}

export interface ProvidersEnvelope {
  data: {
    providers: ProviderDirectoryEntry[];
    configured: string[];
    not_configured: string[];
    cache: { backend: string; status: string; entries?: number };
  };
  meta: {
    retrieved_at: string;
    env: string;
    version: string;
    freshness_stale_after_s: number;
    note: string;
  };
}

/* --------------------------------------------------- wallet connectivity */

export interface WalletVerificationInfo {
  method: string;
  message_hash: string | null;
  custody: string;
  private_key_stored: boolean;
  signature_stored: boolean;
}

export interface WalletLink {
  id: string;
  address: string;
  chain_id: number;
  label: string | null;
  source: string;
  verified_at: string;
  revoked_at: string | null;
  created_at: string;
  verification: WalletVerificationInfo;
}

export interface WalletChallenge {
  challenge_id: string;
  address: string;
  chain_id: number;
  nonce: string;
  message: string;
  issued_at: string;
  expires_at: string;
  signing: {
    standard: string;
    method: string;
    verification: string;
    smart_contract_wallets: string;
  };
  disclosure: string;
}

export interface WalletChallengeEnvelope {
  data: { challenge: WalletChallenge };
  meta: Record<string, unknown> & { expires_in_s?: number };
}

export interface WalletEnvelope {
  data: { wallet: WalletLink };
  meta: Record<string, unknown>;
}

export interface WalletsEnvelope {
  data: { wallets: WalletLink[] };
  meta: Record<string, unknown> & { count?: number; include_revoked?: boolean };
}

/* ------------------------------------------------------- fiat on-ramp */

export interface OnrampAsset {
  symbol: string;
  name: string;
}

export interface OnrampNetwork {
  id: string;
  label: string;
  chain_id: number;
  assets: OnrampAsset[];
  receive_assets: string[];
  note: string;
}

export type OnrampStatus = "ready" | "not_configured" | "misconfigured" | "disabled";

export interface OnrampConfig {
  enabled: boolean;
  status: OnrampStatus | string;
  provider: {
    id: string;
    name: string;
    mode: string;
    host: string;
  };
  sign_in_required: boolean;
  missing_configuration: string[];
  configuration_error: string | null;
  networks: OnrampNetwork[];
  note: string;
}

export interface OnrampConfigEnvelope {
  data: OnrampConfig;
  meta: Record<string, unknown>;
}

export interface OnrampSession {
  provider: string;
  provider_name: string;
  onramp_url: string;
  network: string;
  network_label: string;
  asset: string;
  address: string;
  single_use: boolean;
}

export interface OnrampSessionEnvelope {
  data: OnrampSession;
  meta: Record<string, unknown>;
}

/* --------------------------------------------------- execution workflow */

export interface ExecutionGate {
  id: string;
  status: string;
  label: string;
  detail: string;
}

export interface ExecutionNetworkCapability {
  id: "testnet" | "mainnet";
  label: string;
  enabled: boolean;
  available_with_authorization?: boolean;
  authorization_required?: boolean;
  reason: string | null;
  venues: string[];
  gates?: ExecutionGate[];
}

export interface ExecutionVenueNetwork {
  enabled: boolean;
  available_with_authorization?: boolean;
  endpoint?: string | null;
  participant?: string;
  account_requirement?: string;
  faucet_url?: string;
  signing_mode?: string;
  sdk?: string;
  wired?: boolean;
}

export interface ExecutionVenueCapability {
  id: string;
  name: string;
  venue_type: string;
  custody_note: string;
  networks: {
    testnet: ExecutionVenueNetwork;
    mainnet: ExecutionVenueNetwork;
  };
}

export interface ExecutionCapabilities {
  custody: string;
  stores_private_keys: boolean;
  server_can_sign: boolean;
  signing: {
    model: string;
    standard: string;
    agent_keys: string;
  };
  networks: ExecutionNetworkCapability[];
  venues: ExecutionVenueCapability[];
  order_types: string[];
  time_in_force: string[];
  risk_limits: {
    testnet_max_notional_usd: number;
    mainnet_max_notional_usd?: number;
    min_notional_usd: number;
    intent_ttl_s: number;
    leverage_note: string;
  };
  guard: {
    mainnet_authorization_model: string;
    config_can_unlock_mainnet: boolean;
    database_constraint: string;
    reference: string;
    deployment_kill_switch?: string;
    authorization_table?: string;
  };
  disclosures: string[];
}

export interface ExecutionCapabilitiesEnvelope {
  data: ExecutionCapabilities;
  meta: Record<string, unknown>;
}

export interface VenueMid {
  venue: "hyperliquid";
  network: "testnet" | "mainnet";
  symbol: string;
  asset: string;
  mid: string;
  source: string;
  retrieved_at: string;
  funds: "mock" | "real";
}

export interface VenueMidEnvelope {
  data: VenueMid;
  meta: Record<string, unknown>;
}

export interface MainnetAuthorizationStatus {
  authorized: boolean;
  authorization: {
    id: string;
    scope: string;
    acknowledged_gates: string[];
    note: string | null;
    authorized_at: string;
  } | null;
  deployment_enabled: boolean;
  gates: ExecutionGate[];
  limits: {
    mainnet_max_notional_usd: number;
    intent_ttl_s: number;
  };
}

export interface MainnetAuthorizationEnvelope {
  data: MainnetAuthorizationStatus;
  meta: Record<string, unknown>;
}

export interface VenueFill {
  coin: string;
  oid: number;
  side: string;
  sz: string;
  px: string;
  closedPnl: string;
  fee: string;
  time: number;
  dir?: string;
}

export interface VenueAccountEnvelope {
  data: {
    wallet: { link_id: string; address: string };
    network: "testnet" | "mainnet";
    perps: Record<string, unknown> & {
      state: {
        marginSummary?: { accountValue?: string; totalMarginUsed?: string };
        crossMarginSummary?: { accountValue?: string; totalMarginUsed?: string };
        withdrawable?: string;
        assetPositions?: Array<{
          position: {
            coin: string;
            szi: string;
            entryPx?: string | null;
            positionValue: string;
            unrealizedPnl: string;
            returnOnEquity?: string;
            liquidationPx?: string | null;
            marginUsed?: string;
            leverage?: { type: string; value: number };
          };
        }>;
      };
    };
    spot: Record<string, unknown> & {
      state: {
        balances?: Array<{ coin: string; hold: string; total: string; entryNtl?: string }>;
      };
    };
    open_orders: Record<string, unknown> & {
      orders: Array<{
        coin: string;
        oid: number;
        side: string;
        sz: string;
        limitPx: string;
        timestamp: number;
        asset_index?: number | null;
      }>;
    };
    fills: Record<string, unknown> & {
      fills: VenueFill[];
    };
    funding?: Record<string, unknown> & {
      entries?: Array<{
        time?: number;
        hash?: string;
        delta?: {
          coin?: string;
          usdc?: string;
          fundingRate?: string;
          szi?: string;
          type?: string;
        };
      }>;
      unavailable?: boolean;
    };
    performance?: Record<string, unknown> & {
      portfolio?: Array<
        [
          string,
          {
            accountValueHistory?: Array<[number, string]>;
            pnlHistory?: Array<[number, string]>;
            vlm?: string;
          },
        ]
      >;
      unavailable?: boolean;
    };
  };
  meta: Record<string, unknown>;
}

export type OrderIntentStatus =
  | "awaiting_signature"
  | "rejected"
  | "cancelled"
  | "expired"
  | "submitted"
  | "submission_unknown"
  | "confirmed_open"
  | "confirmed_filled"
  | "confirmed_closed"
  | "venue_rejected"
  | "submit_failed";

export type OrderSide = "buy" | "sell";
export type TimeInForce = "Gtc" | "Ioc" | "Alo";

export interface RiskCheckRecord {
  code: string;
  label: string;
  passed: boolean;
  detail: string;
}

export interface OrderIntentEventRecord {
  id: number;
  type: string;
  payload: Record<string, unknown>;
  created_at: string;
}

export type HyperliquidOrderTrigger = {
  isMarket: boolean;
  triggerPx: string;
  tpsl: "tp" | "sl";
};

export type HyperliquidOrderType =
  | { limit: { tif: TimeInForce } }
  | { trigger: HyperliquidOrderTrigger };

export interface HyperliquidOrderRequest {
  a: number;
  b: boolean;
  p: string;
  s: string;
  r: boolean;
  t: HyperliquidOrderType;
  c: string;
}

export interface OrderActionPreview {
  available: boolean;
  reason?: string;
  venue?: string;
  network?: string;
  order_type?: "limit" | "market" | "trigger";
  trigger?: {
    kind: "tp" | "sl";
    tpsl: "tp" | "sl";
    trigger_px: string;
    is_market: boolean;
    execution_price: string;
    guard_bps: number;
    reference_mark: string | null;
  };
  action?: {
    type: "order";
    orders: HyperliquidOrderRequest[];
    grouping: "na";
  };
  request?: HyperliquidOrderRequest;
  cloid?: string;
  signing?: {
    owner: string;
    address: string;
    scheme: string;
    typed_data_primary_type: string;
    typed_data_domain: {
      name: string;
      version: string;
      chainId: number;
      verifyingContract: string;
    };
    is_testnet: boolean;
    sdk: string;
    server_can_sign: boolean;
    signature_storage: string;
  };
  notes?: string[];
}

export interface OrderReconciliation {
  status: string;
  venue_status?: string;
  found?: boolean;
  cloid_matches?: boolean;
  reported_cloid?: string | null;
  oid?: number | null;
  remaining_size?: string | null;
  original_size?: string | null;
  filled_size?: string | null;
  checked_at?: string;
  source?: string;
  raw?: Record<string, unknown>;
  error_code?: string;
  message?: string;
}

export interface OrderIntent {
  id: string;
  venue: string;
  network: "testnet" | "mainnet";
  status: OrderIntentStatus;
  wallet: { link_id: string; address: string };
  symbol: string;
  venue_asset: string | null;
  asset_index: number | null;
  side: OrderSide;
  order_type: "limit" | "market" | "trigger";
  time_in_force: TimeInForce;
  size: string | null;
  limit_price: string;
  trigger_kind: "tp" | "sl" | null;
  trigger_px: string | null;
  trigger_is_market: boolean | null;
  requested_notional_usd: string | null;
  notional_usd: string | null;
  leverage: string | null;
  reduce_only: boolean;
  cloid: string;
  risk_passed: boolean;
  risk_checks: RiskCheckRecord[];
  rejection_code: string | null;
  rejection_message: string | null;
  venue_metadata: Record<string, unknown>;
  action_preview: OrderActionPreview;
  expires_at: string;
  venue_oid: number | null;
  venue_response: Record<string, unknown> | null;
  reconciliation: OrderReconciliation | null;
  reconciled_at: string | null;
  submitted_at: string | null;
  cancel: {
    status: "reported_ok" | "reported_failed" | "unknown" | "confirmed_cancelled" | null;
    venue_response: Record<string, unknown> | null;
    reported_at: string | null;
    reconciled_at: string | null;
  };
  created_at: string;
  execution_path: {
    signing: string;
    submission: string;
    server_role: string;
    server_can_sign: boolean;
    signature_stored: boolean;
  };
  events?: OrderIntentEventRecord[];
}

export interface CreateOrderIntentRequest {
  venue: "hyperliquid";
  network: "testnet" | "mainnet";
  wallet_link_id: string;
  symbol: string;
  side: OrderSide;
  order_type?: "limit" | "market" | "trigger";
  time_in_force?: TimeInForce;
  size?: string;
  notional_usd?: string;
  limit_price?: string;
  trigger_kind?: "tp" | "sl";
  trigger_px?: string;
  reduce_only?: boolean;
  leverage?: number;
  client_order_id?: string;
}

export interface OrderIntentEnvelope {
  data: { intent: OrderIntent };
  meta: Record<string, unknown>;
}

export interface OrderIntentsEnvelope {
  data: { intents: OrderIntent[] };
  meta: Record<string, unknown> & { count?: number; limit?: number };
}


export interface NewsItem {
  id: string;
  title: string;
  url: string;
  source: string;
  source_id: string;
  published_at: string | null;
  summary: string;
  image_url?: string | null;
}

export interface NewsFeedStatus {
  id: string;
  name: string;
  status: "ok" | "error";
  detail: string | null;
  items: number;
}

export interface NewsPayload {
  items: NewsItem[];
  feeds: NewsFeedStatus[];
  fetched_at: string;
}

export interface NewsEnvelope {
  data: NewsPayload;
  meta: {
    provider: string;
    source: string;
    count: number;
    feeds_ok: number;
    feeds_total: number;
    cache: string;
    cache_ttl_seconds: number;
    fetched_at: string;
    stale?: boolean;
    note: string;
  };
}


export interface AssistantMessage {
  role: "user" | "assistant";
  content: string;
}

export interface AssistantToolTrace {
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  summary: string;
}

export type AssistantAction =
  | { type: "open_view"; view: string }
  | { type: "set_symbol"; symbol: string };

export interface AssistantChatEnvelope {
  data: {
    message: AssistantMessage;
    model: string;
    usage: Record<string, unknown> | null;
    trace?: AssistantToolTrace[];
    actions?: AssistantAction[];
    agentic?: boolean;
  };
  meta: {
    provider: string;
    configured: boolean;
    advisory_only: boolean;
    note: string;
  };
}
