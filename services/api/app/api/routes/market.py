from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.db import get_db
from app.schemas import OHLCVEnvelope, QuoteEnvelope, QuotesEnvelope, SearchEnvelope
from app.services.crypto_catalog import get_crypto_catalog
from app.services.market import MarketService

router = APIRouter(prefix="/market", tags=["market"])

Interval = Literal["1d", "1wk", "1mo", "1h", "15m", "5m", "1m", "45s", "15s", "10s"]
Range = Literal["1d", "5d", "1mo", "3mo", "6mo", "ytd", "1y", "2y", "5y", "10y", "max"]
ProviderName = Literal["auto", "yahoo", "binance", "cnbc", "nasdaq"]


@router.get("/ohlcv", response_model=OHLCVEnvelope, summary="Historical OHLCV bars with provenance")
def ohlcv(
    symbol: str = Query(min_length=1, max_length=32, examples=["AAPL"]),
    interval: Interval = Query(default="1d"),
    range_: Range = Query(default="1y", alias="range"),
    provider: ProviderName = Query(default="auto"),
    db: Session = Depends(get_db),
) -> dict:
    return MarketService(db).get_ohlcv(symbol, interval=interval, range_=range_, provider_name=provider)


@router.get("/quote", response_model=QuoteEnvelope, summary="Delayed quote snapshot with provenance")
def quote(
    symbol: str = Query(min_length=1, max_length=32, examples=["AAPL"]),
    provider: ProviderName = Query(default="auto"),
    db: Session = Depends(get_db),
) -> dict:
    return MarketService(db).get_quote(symbol, provider_name=provider)


@router.get("/quotes", response_model=QuotesEnvelope, summary="Batch quote snapshots (max 12)")
def quotes(
    symbols: str = Query(min_length=1, max_length=256, examples=["AAPL,MSFT,SPY"]),
    provider: ProviderName = Query(default="auto"),
    db: Session = Depends(get_db),
) -> dict:
    parsed = [part.strip() for part in symbols.split(",") if part.strip()]
    return MarketService(db).get_quotes(parsed, provider_name=provider)


@router.get(
    "/crypto/catalog",
    summary="Venue-native crypto market directory",
    description=(
        "Discovers listed crypto instruments from public exchange metadata. "
        "The response contains no prices and does not imply redistribution rights."
    ),
)
def crypto_catalog() -> dict:
    return get_crypto_catalog()


@router.get("/search", response_model=SearchEnvelope, summary="Search the catalog and external instruments")
def search(
    q: str = Query(min_length=1, max_length=64, examples=["apple"]),
    db: Session = Depends(get_db),
) -> dict:
    return MarketService(db).search(q)
