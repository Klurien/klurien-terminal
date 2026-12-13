from __future__ import annotations

import uuid
from datetime import UTC, datetime

from fastapi import APIRouter, Depends
from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from app.db import get_db
from app.models import User, Watchlist, WatchlistItem
from app.schemas import (
    WatchlistCreate,
    WatchlistEnvelope,
    WatchlistItemsUpdate,
    WatchlistsEnvelope,
)
from app.services.auth import (
    api_error,
    ensure_default_watchlist,
    get_current_user,
    get_write_user,
    validate_symbol,
)
from app.services.provenance import iso_utc

router = APIRouter(prefix="/watchlists", tags=["watchlists"])

MAX_WATCHLISTS = 10


def _out(watchlist: Watchlist) -> dict:
    return {
        "id": str(watchlist.id),
        "name": watchlist.name,
        "is_default": watchlist.is_default,
        "symbols": [item.symbol for item in watchlist.items],
        "updated_at": iso_utc(watchlist.updated_at) or "",
    }


def _envelope(watchlists: list[Watchlist]) -> dict:
    return {
        "data": {"watchlists": [_out(watchlist) for watchlist in watchlists]},
        "meta": {
            "count": len(watchlists),
            "served_at": iso_utc(datetime.now(UTC)),
        },
    }


def _owned(db: Session, user: User, watchlist_id: str) -> Watchlist:
    try:
        identifier = uuid.UUID(watchlist_id)
    except ValueError as exc:
        raise api_error(404, "watchlist_not_found", "Watchlist not found.") from exc
    watchlist = db.execute(
        select(Watchlist)
        .where(Watchlist.id == identifier, Watchlist.user_id == user.id)
        .options(selectinload(Watchlist.items))
    ).scalar_one_or_none()
    if watchlist is None:
        raise api_error(404, "watchlist_not_found", "Watchlist not found.")
    return watchlist


def _all(db: Session, user: User) -> list[Watchlist]:
    ensure_default_watchlist(db, user)
    return list(
        db.execute(
            select(Watchlist)
            .where(Watchlist.user_id == user.id)
            .options(selectinload(Watchlist.items))
            .order_by(Watchlist.is_default.desc(), Watchlist.created_at)
        ).scalars()
    )


@router.get("", response_model=WatchlistsEnvelope, summary="List the signed-in user's watchlists")
def list_watchlists(user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    return _envelope(_all(db, user))


@router.post("", response_model=WatchlistEnvelope, status_code=201, summary="Create a watchlist")
def create_watchlist(
    payload: WatchlistCreate,
    user: User = Depends(get_write_user),
    db: Session = Depends(get_db),
) -> dict:
    existing = _all(db, user)
    if len(existing) >= MAX_WATCHLISTS:
        raise api_error(409, "watchlist_limit", f"At most {MAX_WATCHLISTS} watchlists are allowed.")
    name = payload.name.strip()
    if not name:
        raise api_error(422, "invalid_name", "Watchlist name is required.")
    watchlist = Watchlist(user_id=user.id, name=name, is_default=False)
    db.add(watchlist)
    db.commit()
    db.refresh(watchlist)
    return {"data": _out(watchlist), "meta": {"served_at": iso_utc(datetime.now(UTC))}}


@router.put(
    "/{watchlist_id}/items",
    response_model=WatchlistEnvelope,
    summary="Replace the symbols in a watchlist",
)
def replace_items(
    watchlist_id: str,
    payload: WatchlistItemsUpdate,
    user: User = Depends(get_write_user),
    db: Session = Depends(get_db),
) -> dict:
    watchlist = _owned(db, user, watchlist_id)
    seen: set[str] = set()
    symbols: list[str] = []
    for raw in payload.symbols:
        symbol = validate_symbol(raw)
        if symbol in seen:
            continue
        seen.add(symbol)
        symbols.append(symbol)

    watchlist.items = [WatchlistItem(symbol=symbol, position=index) for index, symbol in enumerate(symbols)]
    watchlist.updated_at = datetime.now(UTC)
    db.commit()
    db.refresh(watchlist)
    return {"data": _out(watchlist), "meta": {"served_at": iso_utc(datetime.now(UTC))}}


@router.delete(
    "/{watchlist_id}",
    response_model=WatchlistsEnvelope,
    summary="Delete a non-default watchlist",
)
def delete_watchlist(
    watchlist_id: str,
    user: User = Depends(get_write_user),
    db: Session = Depends(get_db),
) -> dict:
    watchlist = _owned(db, user, watchlist_id)
    if watchlist.is_default:
        raise api_error(409, "default_watchlist", "The default watchlist cannot be deleted.")
    db.delete(watchlist)
    db.commit()
    return _envelope(_all(db, user))


@router.get(
    "/{watchlist_id}",
    response_model=WatchlistEnvelope,
    summary="Read one of the signed-in user's watchlists",
)
def get_watchlist(
    watchlist_id: str,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    watchlist = _owned(db, user, watchlist_id)
    return {"data": _out(watchlist), "meta": {"served_at": iso_utc(datetime.now(UTC))}}
