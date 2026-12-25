from __future__ import annotations

from decimal import Decimal
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


class InstrumentOut(BaseModel):
    symbol: str
    name: str
    asset_class: str
    exchange: str | None = None
    currency: str
    units: str
    provider: str
    provider_symbol: str
    in_catalog: bool = True
    isin: str | None = None
    figi: str | None = None
    cusip: str | None = None
    country: str | None = None
    timezone: str | None = None
    trading_calendar: str | None = None
    instrument_type: str | None = None
    data_status: str = "prototype_public"
    data_status_note: str | None = None


class BarOut(BaseModel):
    time: str | int = Field(description="Business day (YYYY-MM-DD) or UTC epoch seconds for intraday bars")
    open: float
    high: float
    low: float
    close: float
    adj_close: float | None = None
    volume: float | None = None


class ProvenanceMeta(BaseModel):
    model_config = ConfigDict(extra="allow")

    provider: str
    provider_name: str
    dataset: str
    retrieved_at: str
    served_at: str | None = None
    currency: str
    units: str
    frequency: str
    update_frequency: str
    delay: str
    is_live: bool = False
    cache: str
    quality: dict[str, Any]
    warnings: list[str] = Field(default_factory=list)
    license: dict[str, Any]
    instrument: dict[str, Any] | None = None


class OHLCVData(BaseModel):
    symbol: str
    interval: str
    range: str
    bars: list[BarOut]


class OHLCVEnvelope(BaseModel):
    data: OHLCVData
    meta: ProvenanceMeta


class QuoteData(BaseModel):
    symbol: str
    price: float
    previous_close: float | None
    change: float | None
    change_pct: float | None
    currency: str
    exchange: str | None
    instrument_type: str | None
    market_time: str | None


class QuoteEnvelope(BaseModel):
    data: QuoteData
    meta: ProvenanceMeta


class QuotesData(BaseModel):
    quotes: list[QuoteEnvelope]
    errors: list[dict[str, str]]


class QuotesMeta(BaseModel):
    model_config = ConfigDict(extra="allow")

    dataset: str
    requested: int
    returned: int
    failed: int
    providers: list[str]
    retrieved_at: str
    is_live: bool = False
    quality: dict[str, Any]
    warnings: list[str]


class QuotesEnvelope(BaseModel):
    data: QuotesData
    meta: QuotesMeta


class SearchHitOut(BaseModel):
    symbol: str
    name: str
    asset_class: str
    exchange: str | None
    currency: str | None
    units: str
    provider: str
    in_catalog: bool
    score: float | None = None


class SearchEnvelope(BaseModel):
    data: dict[str, list[SearchHitOut]]
    meta: dict[str, Any]


class InstrumentsData(BaseModel):
    instruments: list[InstrumentOut]
    total: int


class InstrumentsEnvelope(BaseModel):
    data: InstrumentsData
    meta: dict[str, Any]


class ProviderHealthOut(BaseModel):
    provider: str
    status: Literal["ok", "degraded", "error", "not_configured"]
    latency_ms: float | None = None
    detail: str | None = None
    checked_at: str


class HealthData(BaseModel):
    status: Literal["ok", "degraded"]
    service: dict[str, Any]
    checks: dict[str, Any]
    time: str


class HealthEnvelope(BaseModel):
    data: HealthData


# --------------------------------------------------------------------- identity
class RegisterRequest(BaseModel):
    email: str = Field(min_length=3, max_length=254)
    password: str = Field(min_length=1, max_length=200)
    display_name: str = Field(min_length=1, max_length=80)


class LoginRequest(BaseModel):
    email: str = Field(min_length=3, max_length=254)
    password: str = Field(min_length=1, max_length=200)


class UserOut(BaseModel):
    id: str
    email: str
    display_name: str
    role: str
    created_at: str


class AuthData(BaseModel):
    authenticated: bool
    user: UserOut | None = None
    session_expires_at: str | None = None


class AuthEnvelope(BaseModel):
    data: AuthData
    meta: dict[str, Any]


# ------------------------------------------------------------------- watchlists
class WatchlistOut(BaseModel):
    id: str
    name: str
    is_default: bool
    symbols: list[str]
    updated_at: str


class WatchlistsData(BaseModel):
    watchlists: list[WatchlistOut]


class WatchlistsEnvelope(BaseModel):
    data: WatchlistsData
    meta: dict[str, Any]


class WatchlistEnvelope(BaseModel):
    data: WatchlistOut
    meta: dict[str, Any]


class WatchlistCreate(BaseModel):
    name: str = Field(min_length=1, max_length=60)


class WatchlistItemsUpdate(BaseModel):
    symbols: list[str] = Field(max_length=50)


# -------------------------------------------------------------------- workspaces
class WorkspaceOut(BaseModel):
    id: str
    name: str
    layout: dict[str, Any]
    is_default: bool
    updated_at: str


class WorkspacesEnvelope(BaseModel):
    data: dict[str, Any]
    meta: dict[str, Any]


class WorkspaceEnvelope(BaseModel):
    data: WorkspaceOut
    meta: dict[str, Any]


class WorkspaceCreate(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    layout: dict[str, Any] = Field(default_factory=dict)
    is_default: bool = False


class WorkspaceUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=60)
    layout: dict[str, Any] | None = None
    is_default: bool | None = None


# -------------------------------------------------------------------- companies
class CompanyEnvelope(BaseModel):
    data: dict[str, Any]
    meta: ProvenanceMeta


class CompanyFilingsEnvelope(BaseModel):
    data: dict[str, Any]
    meta: ProvenanceMeta


class CompanyStatementsEnvelope(BaseModel):
    data: dict[str, Any]
    meta: ProvenanceMeta


class CompanyCompareEnvelope(BaseModel):
    data: dict[str, Any]
    meta: ProvenanceMeta


class CompanyScreenerEnvelope(BaseModel):
    data: dict[str, Any]
    meta: ProvenanceMeta


class CompanyResearchRequest(BaseModel):
    symbols: list[str] = Field(min_length=1, max_length=5)
    period: Literal["annual", "quarterly"] = "annual"
    limit: int = Field(default=4, ge=1, le=8)
    title: str | None = Field(default=None, max_length=80)


# --------------------------------------------------------------------- research
class QuantRunRequest(BaseModel):
    symbols: list[str] = Field(min_length=1, max_length=3)
    interval: Literal["1d"] = "1d"
    range: Literal["1mo", "3mo", "6mo", "1y"] = "6mo"
    title: str | None = Field(default=None, max_length=80)
    question: str | None = Field(default=None, max_length=500)


class QuantLabParams(BaseModel):
    window: int | None = Field(default=None, ge=5, le=200)
    fast: int | None = Field(default=None, ge=2, le=100)
    slow: int | None = Field(default=None, ge=3, le=200)
    lookback: int | None = Field(default=None, ge=2, le=200)
    entry_pct: float | None = Field(default=None, gt=0, lt=0.5)
    initial_capital: float | None = Field(default=None, ge=1000, le=100_000_000)
    cost_bps: float | None = Field(default=None, ge=0, le=500)
    slippage_bps: float | None = Field(default=None, ge=0, le=500)
    strategy: Literal["sma_crossover", "momentum", "mean_reversion"] | None = None


class QuantLabRequest(BaseModel):
    analysis: Literal[
        "statistics",
        "correlation",
        "volatility",
        "regression",
        "risk",
        "backtest",
    ]
    symbols: list[str] = Field(min_length=1, max_length=3)
    range: Literal["1mo", "3mo", "6mo", "1y"] = "1y"
    title: str | None = Field(default=None, max_length=80)
    question: str | None = Field(default=None, max_length=500)
    params: QuantLabParams = Field(default_factory=QuantLabParams)


class ResearchEnvelope(BaseModel):
    data: dict[str, Any]
    meta: dict[str, Any]


# ---------------------------------------------------------------------- api keys
class ApiKeyCreate(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    scopes: list[Literal["read", "write"]] = Field(default_factory=lambda: ["read"], max_length=2)
    expires_in_days: int | None = Field(default=None, ge=1, le=3650)


class ApiKeyOut(BaseModel):
    id: str
    name: str
    prefix: str
    scopes: list[str]
    created_at: str
    last_used_at: str | None
    expires_at: str | None


class ApiKeysEnvelope(BaseModel):
    data: dict[str, Any]
    meta: dict[str, Any]


class AdminUserPatch(BaseModel):
    role: Literal["member", "admin"] | None = None
    is_active: bool | None = None


class AdminEnvelope(BaseModel):
    data: dict[str, Any]
    meta: dict[str, Any]


# ------------------------------------------------------------------------ alerts
AlertKind = Literal["price_above", "price_below", "pct_change_above", "pct_change_below"]


class AlertCreate(BaseModel):
    symbol: str = Field(min_length=1, max_length=32)
    kind: AlertKind
    threshold: float = Field(gt=0)
    cooldown_s: int = Field(default=300, ge=30, le=86400)


class AlertUpdate(BaseModel):
    threshold: float | None = Field(default=None, gt=0)
    cooldown_s: int | None = Field(default=None, ge=30, le=86400)
    is_active: bool | None = None


class AlertOut(BaseModel):
    id: str
    symbol: str
    kind: str
    threshold: float
    cooldown_s: int
    is_active: bool
    last_triggered_at: str | None
    created_at: str


class AlertEventOut(BaseModel):
    id: int
    alert_id: str
    symbol: str
    kind: str
    triggered_at: str
    observed_value: float | None
    quote_price: float | None
    change_pct: float | None
    provider: str | None
    message: str
    delivered: bool


class AlertsEnvelope(BaseModel):
    data: dict[str, Any]
    meta: dict[str, Any]


class AlertEventsEnvelope(BaseModel):
    data: dict[str, Any]
    meta: dict[str, Any]


# --------------------------------------------------------------------- execution
class WalletChallengeRequest(BaseModel):
    address: str = Field(
        min_length=42, max_length=42, examples=["0x0000000000000000000000000000000000000000"]
    )
    chain_id: int = Field(ge=1, le=2_147_483_647, examples=[1])


class WalletLinkCreate(BaseModel):
    challenge_id: str = Field(min_length=8, max_length=64)
    address: str = Field(min_length=42, max_length=42)
    signature: str = Field(min_length=132, max_length=132, description="0x-prefixed 65-byte ECDSA signature")
    label: str | None = Field(default=None, max_length=60)


class OrderIntentCreate(BaseModel):
    venue: Literal["hyperliquid"] = "hyperliquid"
    # Mainnet is accepted here only for users with an active owner
    # authorization; the execution guard returns 403 mainnet_execution_locked
    # otherwise (never a generic validation error).
    network: Literal["testnet", "mainnet"] = "testnet"
    wallet_link_id: str = Field(min_length=8, max_length=64)
    symbol: str = Field(min_length=1, max_length=32, examples=["ETH-USD"])
    side: Literal["buy", "sell"]
    # "market" is signed as an IOC limit at limit_price, the worst acceptable
    # fill price; the venue cancels any unfilled remainder. "trigger" is a
    # reduce-only take-profit or stop-loss order executed as a market order
    # when Hyperliquid's mark price crosses trigger_px; its worst-fill limit
    # price is computed server-side with a 10% guard.
    order_type: Literal["limit", "market", "trigger"] = "limit"
    time_in_force: Literal["Gtc", "Ioc", "Alo"] = "Gtc"
    size: Decimal | None = Field(
        default=None,
        gt=0,
        le=Decimal("1000000"),
        description="Base-asset quantity; exclusive with notional_usd",
    )
    notional_usd: Decimal | None = Field(
        default=None,
        gt=0,
        le=Decimal("1000000000"),
        description="Requested USD notional; rounded down to size",
    )
    limit_price: Decimal | None = Field(
        default=None,
        gt=0,
        ge=Decimal("0.000001"),
        le=Decimal("1000000000"),
        description=(
            "Limit price for limit/market orders; omitted for trigger orders "
            "(the worst-fill guard is computed server-side)."
        ),
    )
    trigger_kind: Literal["tp", "sl"] | None = Field(
        default=None,
        description="Take-profit ('tp') or stop-loss ('sl'); required for trigger orders.",
    )
    trigger_px: Decimal | None = Field(
        default=None,
        gt=0,
        ge=Decimal("0.000001"),
        le=Decimal("1000000000"),
        description="Mark price that triggers the order; required for trigger orders.",
    )
    reduce_only: bool = False
    leverage: Decimal | None = Field(default=None, ge=1, le=100)
    client_order_id: str | None = Field(default=None, max_length=66)

    @field_validator("size", "notional_usd", "limit_price", "trigger_px", "leverage")
    @classmethod
    def _finite_decimal(cls, value: Decimal | None) -> Decimal | None:
        # Reject NaN/Infinity before they can reach SQL numeric columns.
        if value is not None and not value.is_finite():
            raise ValueError("Must be a finite decimal.")
        return value

    @model_validator(mode="after")
    def _exactly_one_size_input(self) -> OrderIntentCreate:
        if (self.size is None) == (self.notional_usd is None):
            raise ValueError("Provide exactly one of size or notional_usd.")
        return self


class OrderIntentSubmission(BaseModel):
    # "unknown" means the signed request left the browser but no venue response
    # was observed (timeout/network failure), so reconciliation must decide.
    outcome: Literal["ok", "error", "unknown"]
    venue_response: dict[str, Any] = Field(default_factory=dict)


class VenueCancelSubmission(BaseModel):
    """Browser-reported result of a wallet-signed venue cancel."""

    outcome: Literal["ok", "error", "unknown"]
    venue_response: dict[str, Any] = Field(default_factory=dict)


class MainnetAuthorizationCreate(BaseModel):
    user_id: str = Field(min_length=8, max_length=64)
    acknowledged_gates: list[str] = Field(default_factory=list, max_length=20)
    note: str | None = Field(default=None, max_length=500)


class OnrampSessionCreate(BaseModel):
    address: str = Field(
        min_length=42,
        max_length=42,
        examples=["0x0000000000000000000000000000000000000000"],
        description="Public EVM wallet address that receives the purchased crypto",
    )
    network: str = Field(min_length=2, max_length=24, examples=["base"])
    asset: str = Field(min_length=2, max_length=12, examples=["USDC"])

    @field_validator("address")
    @classmethod
    def _evm_address(cls, value: str) -> str:
        candidate = value.strip()
        hex_digits = "0123456789abcdefABCDEF"
        if (
            len(candidate) != 42
            or not candidate.startswith("0x")
            or any(char not in hex_digits for char in candidate[2:])
        ):
            raise ValueError("Enter a valid 0x… public wallet address.")
        return candidate

    @field_validator("network")
    @classmethod
    def _normalize_network(cls, value: str) -> str:
        return value.strip().lower()

    @field_validator("asset")
    @classmethod
    def _normalize_asset(cls, value: str) -> str:
        return value.strip().upper()


class WalletEnvelope(BaseModel):
    data: dict[str, Any]
    meta: dict[str, Any]


class ExecutionEnvelope(BaseModel):
    data: dict[str, Any]
    meta: dict[str, Any]
