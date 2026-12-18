from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Query

from app.services.crypto_market import CryptoMarketService

router = APIRouter(prefix="/crypto", tags=["crypto"])

Order = Literal[
    "market_cap_desc",
    "market_cap_asc",
    "volume_desc",
    "volume_asc",
    "id_asc",
    "id_desc",
]
Interval = Literal["1d", "1wk", "1mo", "1h", "15m", "5m", "1m", "45s", "15s", "10s"]
Range = Literal["1d", "5d", "1mo", "3mo", "6mo", "ytd", "1y", "2y", "5y", "10y", "max"]


@router.get("/overview", summary="Global crypto market overview")
def overview() -> dict:
    return CryptoMarketService().overview()


@router.get("/markets", summary="Paginated crypto market table")
def markets(
    page: int = Query(default=1, ge=1),
    per_page: int = Query(default=100, ge=1, le=250),
    order: Order = Query(default="market_cap_desc"),
    category: str | None = Query(default=None, max_length=100),
) -> dict:
    return CryptoMarketService().markets(page=page, per_page=per_page, order=order, category=category)


@router.get("/categories", summary="Crypto market categories")
def categories() -> dict:
    return CryptoMarketService().categories()


@router.get("/ohlcv", summary="Aggregate CoinGecko OHLC fallback for assets without venue candles")
def ohlcv(
    symbol: str = Query(min_length=1, max_length=32, examples=["USYC-USD"]),
    interval: Interval = Query(default="1m"),
    range_: Range = Query(default="1d", alias="range"),
) -> dict:
    return CryptoMarketService().ohlcv(symbol, interval=interval, range_=range_)


@router.get("/quotes", summary="Aggregate CoinGecko quotes for assets without venue quotes")
def quotes(symbols: str = Query(min_length=1, max_length=128, examples=["USYC-USD"])) -> dict:
    parsed = [part.strip() for part in symbols.split(",") if part.strip()]
    return CryptoMarketService().aggregate_quotes(parsed)


@router.get("/assets/{asset_id}", summary="CoinGecko asset detail")
def asset(asset_id: str) -> dict:
    return CryptoMarketService().asset(asset_id)
