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


@router.get("/assets/{asset_id}", summary="CoinGecko asset detail")
def asset(asset_id: str) -> dict:
    return CryptoMarketService().asset(asset_id)
