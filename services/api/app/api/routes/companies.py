from __future__ import annotations

from datetime import UTC, datetime
from typing import Literal

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.db import get_db
from app.models import User
from app.schemas import (
    CompanyCompareEnvelope,
    CompanyEnvelope,
    CompanyFilingsEnvelope,
    CompanyResearchRequest,
    CompanyScreenerEnvelope,
    CompanyStatementsEnvelope,
    ResearchEnvelope,
)
from app.services.auth import get_write_user
from app.services.companies import CompanyService
from app.services.provenance import iso_utc
from app.services.research import ResearchService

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


@router.get(
    "/screener",
    response_model=CompanyScreenerEnvelope,
    summary="Screen the stored SEC company universe (explicitly not SEC-wide)",
)
def screener(
    min_revenue: float | None = Query(default=None),
    min_net_margin: float | None = Query(default=None),
    max_liabilities_to_equity: float | None = Query(default=None, ge=0),
    min_current_ratio: float | None = Query(default=None),
    min_revenue_growth: float | None = Query(default=None),
    sort: Literal[
        "revenue",
        "net_margin",
        "liabilities_to_equity",
        "current_ratio",
        "revenue_growth",
    ] = Query(default="revenue"),
    order: Literal["asc", "desc"] = Query(default="desc"),
    limit: int = Query(default=25, ge=1, le=100),
    db: Session = Depends(get_db),
) -> dict:
    return CompanyService(db).screener(
        min_revenue=min_revenue,
        min_net_margin=min_net_margin,
        max_liabilities_to_equity=max_liabilities_to_equity,
        min_current_ratio=min_current_ratio,
        min_revenue_growth=min_revenue_growth,
        sort=sort,
        order=order,
        limit=limit,
    )


@router.post(
    "/research",
    response_model=ResearchEnvelope,
    status_code=201,
    summary="Save an immutable company research report",
)
def save_company_research(
    payload: CompanyResearchRequest,
    user: User = Depends(get_write_user),
    db: Session = Depends(get_db),
) -> dict:
    run = ResearchService(db).run_company_snapshot(
        user,
        symbols=payload.symbols,
        period=payload.period,
        limit=payload.limit,
        title=payload.title,
    )
    return {
        "data": {"run": ResearchService.serialize(run)},
        "meta": {
            "engine": run.engine,
            "engine_version": run.engine_version,
            "result_hash": run.result_hash,
            "dataset_hashes": list(run.dataset_hashes),
            "reproducible": True,
            "snapshot_pinned": False,
            "note": (
                "Company reports pin SEC XBRL snapshot hashes, not market bar sets. "
                "They are immutable research runs and are replayed from their stored result."
            ),
            "generated_at": iso_utc(run.created_at),
            "served_at": iso_utc(datetime.now(UTC)),
        },
    }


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
