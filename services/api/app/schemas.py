from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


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
