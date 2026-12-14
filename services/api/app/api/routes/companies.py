from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.db import get_db
from app.schemas import (
    CompanyCompareEnvelope,
    CompanyEnvelope,
    CompanyFilingsEnvelope,
    CompanyStatementsEnvelope,
)
from app.services.companies import CompanyService

router = APIRouter(prefix="/companies", tags=["companies"])


@router.get(
    "/compare",
    response_model=CompanyCompareEnvelope,
    summary="Compare 2-5 SEC filers on as-reported statements and ratios",
)
def compare(
    symbols: str = Query(
        min_length=3,
        max_length=80,
        description="Comma-separated symbols, 2-5 unique",
        examples=["AAPL,MSFT"],
    ),
    period: Literal["annual", "quarterly"] = Query(default="annual"),
    limit: int = Query(default=4, ge=1, le=8),
    db: Session = Depends(get_db),
) -> dict:
    parsed = [part.strip() for part in symbols.split(",") if part.strip()]
    return CompanyService(db).compare(parsed, period=period, limit=limit)


@router.get("/{symbol}", response_model=CompanyEnvelope, summary="SEC company profile")
def company(
    symbol: str,
    force: bool = Query(default=False, description="Bypass the 24h profile cache"),
    db: Session = Depends(get_db),
) -> dict:
    return CompanyService(db).profile(symbol, force=force)


@router.get(
    "/{symbol}/filings",
    response_model=CompanyFilingsEnvelope,
    summary="Recent SEC filings",
)
def filings(
    symbol: str,
    limit: int = Query(default=20, ge=1, le=200),
    form: str | None = Query(default=None, max_length=12, examples=["10-K"]),
    db: Session = Depends(get_db),
) -> dict:
    return CompanyService(db).filings(symbol, limit=limit, form=form)


@router.get(
    "/{symbol}/statements",
    response_model=CompanyStatementsEnvelope,
    summary="As-reported SEC XBRL financial statements",
)
def statements(
    symbol: str,
    period: Literal["annual", "quarterly"] = Query(default="annual"),
    limit: int = Query(default=6, ge=1, le=12),
    force: bool = Query(default=False, description="Bypass the 24h facts cache"),
    db: Session = Depends(get_db),
) -> dict:
    return CompanyService(db).statements(symbol, period=period, limit=limit, force=force)
