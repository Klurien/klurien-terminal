from __future__ import annotations

from datetime import UTC, datetime

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.db import get_db
from app.models import ResearchRun, User
from app.schemas import QuantLabRequest, QuantRunRequest, ResearchEnvelope
from app.services.auth import get_current_user, get_write_user
from app.services.provenance import iso_utc
from app.services.quant_lab import ANALYSES, LAB_ENGINE_VERSION, STRATEGIES
from app.services.research import MAX_SYMBOLS, ResearchService

router = APIRouter(prefix="/research", tags=["research"])


def _run_envelope(run: ResearchRun, include_result: bool = True) -> dict:
    return {
        "data": {"run": ResearchService.serialize(run, include_result=include_result)},
        "meta": {
            "engine": run.engine,
            "engine_version": run.engine_version,
            "result_hash": run.result_hash,
            "dataset_hashes": list(run.dataset_hashes),
            "reproducible": True,
            "snapshot_pinned": all(
                source.bar_set_id is not None
                for source in run.sources
                if source.source_type == "market.ohlcv"
            ),
            "generated_at": iso_utc(run.created_at),
            "note": (
                "Replay from the pinned snapshot, then optionally check whether live data has "
                "drifted. Hashes cover the exact datasets and result consumed by this run."
            ),
        },
    }


@router.post(
    "/runs/quant",
    response_model=ResearchEnvelope,
    status_code=201,
    summary="Run a reproducible quantitative analysis",
)
def create_quant_run(
    payload: QuantRunRequest,
    user: User = Depends(get_write_user),
    db: Session = Depends(get_db),
) -> dict:
    run = ResearchService(db).run_quant(
        user,
        symbols=payload.symbols,
        interval=payload.interval,
        range_=payload.range,
        title=payload.title,
        question=payload.question,
    )
    return _run_envelope(run)


@router.post(
    "/runs/lab",
    response_model=ResearchEnvelope,
    status_code=201,
    summary="Run a reproducible Quant Lab analysis or backtest",
)
def create_lab_run(
    payload: QuantLabRequest,
    user: User = Depends(get_write_user),
    db: Session = Depends(get_db),
) -> dict:
    run = ResearchService(db).run_quant_lab(
        user,
        analysis=payload.analysis,
        symbols=payload.symbols,
        range_=payload.range,
        params=payload.params.model_dump(exclude_none=True),
        title=payload.title,
        question=payload.question,
    )
    return _run_envelope(run)


@router.get("/lab/capabilities", response_model=ResearchEnvelope, summary="Quant Lab capabilities")
def lab_capabilities() -> dict:
    return {
        "data": {
            "analyses": list(ANALYSES),
            "strategies": list(STRATEGIES),
            "ranges": ["1mo", "3mo", "6mo", "1y"],
            "max_symbols": MAX_SYMBOLS,
            "engine_version": LAB_ENGINE_VERSION,
            "limitations": [
                "Daily bars only in Quant Lab v1.",
                "Backtests are long-only, fully invested per-symbol sleeves and use common dates only.",
                "No survivorship-free universe, shorting, leverage, dividends, taxes or liquidity model.",
            ],
        },
        "meta": {"served_at": iso_utc(datetime.now(UTC))},
    }


@router.get("/runs", response_model=ResearchEnvelope, summary="List saved research runs")
def list_runs(
    limit: int = Query(default=20, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    runs = ResearchService(db).list_runs(user, limit=limit, offset=offset)
    return {
        "data": {"runs": [ResearchService.serialize(run, include_result=False) for run in runs]},
        "meta": {
            "count": len(runs),
            "limit": limit,
            "offset": offset,
            "served_at": iso_utc(datetime.now(UTC)),
        },
    }


@router.get("/runs/{run_id}", response_model=ResearchEnvelope, summary="Inspect a research run")
def get_run(
    run_id: str,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    run = ResearchService(db).get_run(user, run_id)
    return _run_envelope(run)


@router.post(
    "/runs/{run_id}/verify",
    response_model=ResearchEnvelope,
    summary="Replay a run from its pinned snapshot and optionally check live drift",
)
def verify_run(
    run_id: str,
    include_live: bool = Query(
        default=True,
        description="Also refetch current data and report whether the live dataset has drifted.",
    ),
    user: User = Depends(get_write_user),
    db: Session = Depends(get_db),
) -> dict:
    outcome = ResearchService(db).verify(user, run_id, include_live=include_live)
    verification = outcome["verification"]
    return {
        "data": outcome,
        "meta": {
            "status": verification["status"],
            "checked_at": verification["checked_at"],
            "served_at": iso_utc(datetime.now(UTC)),
        },
    }
