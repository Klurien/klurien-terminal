from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

ASSET_CLASSES = (
    "equity",
    "etf",
    "index",
    "fx",
    "commodity",
    "crypto",
    "fixed_income",
    "derivative",
)


@dataclass(frozen=True)
class LicenseInfo:
    name: str
    redistribution: str
    terms_url: str
    attribution: str | None = None
    note: str | None = None


@dataclass(frozen=True)
class ProviderCapabilities:
    """What a provider has actually been implemented and verified to support.

    Declared here (not inferred from the vendor's marketing) and asserted by
    tests, so a provider cannot silently claim more than its adapter does.
    """

    asset_classes: tuple[str, ...]
    intervals: tuple[str, ...]
    realtime: str  # delayed | indicative_delayed | near_realtime_public | licensed_realtime
    authentication: str  # none | api_key | oauth | licensed_contract
    redistribution: str  # prohibited | check_terms | licensed
    historical_depth: str
    notes: tuple[str, ...] = ()


@dataclass(frozen=True)
class ProviderMeta:
    id: str
    name: str
    datasets: tuple[str, ...]
    license: LicenseInfo
    homepage: str
    delay_policy: str
    capabilities: ProviderCapabilities


@dataclass(frozen=True)
class Bar:
    ts: datetime
    open: float
    high: float
    low: float
    close: float
    volume: float | None = None
    adj_close: float | None = None


@dataclass
class OHLCVResult:
    provider: str
    symbol: str
    interval: str
    range: str
    bars: list[Bar]
    retrieved_at: datetime
    currency: str
    exchange: str | None
    timezone: str | None
    instrument_type: str | None
    instrument_name: str | None
    price_adjustment: str
    bar_time_format: str  # business_day | epoch_seconds
    warnings: list[str] = field(default_factory=list)
    quality: dict[str, Any] = field(default_factory=dict)
    raw_meta: dict[str, Any] = field(default_factory=dict)


@dataclass
class Quote:
    provider: str
    symbol: str
    price: float
    previous_close: float | None
    change: float | None
    change_pct: float | None
    currency: str
    exchange: str | None
    instrument_type: str | None
    market_time: datetime | None
    retrieved_at: datetime
    warnings: list[str] = field(default_factory=list)
    raw_meta: dict[str, Any] = field(default_factory=dict)


@dataclass
class SearchHit:
    symbol: str
    name: str
    asset_class: str
    exchange: str | None
    currency: str | None
    provider: str
    in_catalog: bool = False
    score: float | None = None


@dataclass
class ProviderHealth:
    provider: str
    status: str  # ok | degraded | error | not_configured
    latency_ms: float | None = None
    detail: str | None = None
    checked_at: datetime | None = None


class ProviderError(Exception):
    def __init__(
        self,
        code: str,
        message: str,
        *,
        provider: str,
        status_code: int = 502,
        detail: str | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.provider = provider
        self.status_code = status_code
        self.detail = detail


class MarketDataProvider(ABC):
    meta: ProviderMeta

    @abstractmethod
    def health(self) -> ProviderHealth: ...

    @abstractmethod
    def ohlcv(self, symbol: str, interval: str, range_: str) -> OHLCVResult: ...

    @abstractmethod
    def quote(self, symbol: str) -> Quote: ...

    def search(self, query: str, limit: int = 10) -> list[SearchHit]:
        return []

    def close(self) -> None:
        return None
