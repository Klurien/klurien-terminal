from __future__ import annotations

from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.db import get_db
from app.models import Instrument
from app.providers.base import ASSET_CLASSES
from app.schemas import InstrumentOut, InstrumentsEnvelope
from app.services.provenance import iso_utc

router = APIRouter(prefix="/instruments", tags=["instruments"])


def _out(row: Instrument) -> InstrumentOut:
    return InstrumentOut(
        symbol=row.symbol,
        name=row.name,
        asset_class=row.asset_class,
        exchange=row.exchange,
        currency=row.currency,
        units=row.units,
        provider=row.provider,
        provider_symbol=row.provider_symbol,
        in_catalog=True,
        isin=row.isin,
        figi=row.figi,
        cusip=row.cusip,
        country=row.country,
        timezone=row.timezone,
        trading_calendar=row.trading_calendar,
        instrument_type=row.instrument_type,
        data_status=row.data_status,
        data_status_note=row.data_status_note,
    )


@router.get("", response_model=InstrumentsEnvelope, summary="List and filter the instrument catalog")
def list_instruments(
    q: str | None = Query(default=None, max_length=64),
    asset_class: str | None = Query(default=None),
    limit: int = Query(default=100, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db),
) -> dict:
    statement = select(Instrument).where(Instrument.active.is_(True))
    count_statement = select(func.count()).select_from(Instrument).where(Instrument.active.is_(True))
    if q:
        pattern = f"%{q.strip()}%"
        statement = statement.where((Instrument.symbol.ilike(pattern)) | (Instrument.name.ilike(pattern)))
        count_statement = count_statement.where(
            (Instrument.symbol.ilike(pattern)) | (Instrument.name.ilike(pattern))
        )
    if asset_class:
        if asset_class not in ASSET_CLASSES:
            raise HTTPException(
                status_code=422,
                detail={
                    "error": {
                        "code": "invalid_asset_class",
                        "message": f"Unknown asset class '{asset_class}'.",
                    }
                },
            )
        statement = statement.where(Instrument.asset_class == asset_class)
        count_statement = count_statement.where(Instrument.asset_class == asset_class)

    total = db.execute(count_statement).scalar_one()
    rows = db.execute(statement.order_by(Instrument.sort_order).offset(offset).limit(limit)).scalars().all()
    return {
        "data": {"instruments": [_out(row) for row in rows], "total": total},
        "meta": {
            "dataset": "catalog.instruments",
            "retrieved_at": iso_utc(datetime.now(UTC)),
            "count": len(rows),
            "offset": offset,
            "limit": limit,
        },
    }


@router.get("/{symbol:path}", response_model=InstrumentOut, summary="Instrument catalog entry")
def get_instrument(symbol: str, db: Session = Depends(get_db)) -> InstrumentOut:
    row = db.get(Instrument, symbol) or db.get(Instrument, symbol.upper())
    if row is None:
        raise HTTPException(
            status_code=404,
            detail={
                "error": {
                    "code": "instrument_not_found",
                    "message": (
                        f"'{symbol}' is not in the curated catalog. Use /market/ohlcv for ad-hoc symbols."
                    ),
                }
            },
        )
    return _out(row)
