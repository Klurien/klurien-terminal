from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from typing import Literal

from fastapi import APIRouter, Depends, Query
from sqlalchemy import func, select, text
from sqlalchemy.orm import Session

from app.db import get_db
from app.models import (
    Alert,
    AlertEvent,
    ApiKey,
    BarSet,
    PriceBar,
    ProviderFetch,
    SavedWorkspace,
    User,
    UserSession,
    Watchlist,
)
from app.schemas import AdminEnvelope, AdminUserPatch
from app.services.auth import api_error, get_admin_user
from app.services.provenance import iso_utc

router = APIRouter(prefix="/admin", tags=["admin"])


def _user_out(user: User) -> dict:
    return {
        "id": str(user.id),
        "email": user.email,
        "display_name": user.display_name,
        "role": user.role,
        "is_active": user.is_active,
        "created_at": iso_utc(user.created_at) or "",
    }


@router.get("/overview", response_model=AdminEnvelope, summary="Operational overview")
def overview(_: User = Depends(get_admin_user), db: Session = Depends(get_db)) -> dict:
    now = datetime.now(UTC)
    day_ago = now - timedelta(hours=24)

    def count(model, *where) -> int:
        return db.execute(select(func.count()).select_from(model).where(*where)).scalar_one()

    fetch_counts = dict(
        db.execute(
            select(ProviderFetch.status, func.count())
            .where(ProviderFetch.requested_at >= day_ago)
            .group_by(ProviderFetch.status)
        ).all()
    )
    db_size = db.execute(text("SELECT pg_database_size(current_database())")).scalar_one()

    return {
        "data": {
            "users": {
                "total": count(User),
                "active": count(User, User.is_active.is_(True)),
                "admins": count(User, User.role == "admin"),
            },
            "sessions": {
                "active": count(
                    UserSession,
                    UserSession.revoked_at.is_(None),
                    UserSession.expires_at > now,
                )
            },
            "user_state": {
                "watchlists": count(Watchlist),
                "workspaces": count(SavedWorkspace),
                "api_keys_active": count(ApiKey, ApiKey.revoked_at.is_(None)),
            },
            "intelligence": {
                "alerts": count(Alert),
                "alerts_active": count(Alert, Alert.is_active.is_(True)),
                "alert_events": count(AlertEvent),
            },
            "market_data": {
                "bar_sets": count(BarSet),
                "price_bars": count(PriceBar),
                "provider_fetches_24h": {
                    "ok": fetch_counts.get("ok", 0),
                    "error": fetch_counts.get("error", 0),
                },
            },
            "database_size_bytes": db_size,
        },
        "meta": {
            "generated_at": iso_utc(now),
            "source": "operational PostgreSQL tables",
            "window": "provider fetches over the last 24 hours",
        },
    }


@router.get("/users", response_model=AdminEnvelope, summary="List user accounts")
def list_users(
    q: str | None = Query(default=None, max_length=64),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    _: User = Depends(get_admin_user),
    db: Session = Depends(get_db),
) -> dict:
    statement = select(User)
    count_statement = select(func.count()).select_from(User)
    if q:
        pattern = f"%{q.strip()}%"
        condition = User.email.ilike(pattern) | User.display_name.ilike(pattern)
        statement = statement.where(condition)
        count_statement = count_statement.where(condition)
    total = db.execute(count_statement).scalar_one()
    users = db.execute(statement.order_by(User.created_at.desc()).offset(offset).limit(limit)).scalars().all()
    return {
        "data": {"users": [_user_out(user) for user in users]},
        "meta": {"total": total, "limit": limit, "offset": offset},
    }


@router.patch(
    "/users/{user_id}",
    response_model=AdminEnvelope,
    summary="Change a user's role or active status",
)
def update_user(
    user_id: str,
    payload: AdminUserPatch,
    admin: User = Depends(get_admin_user),
    db: Session = Depends(get_db),
) -> dict:
    try:
        identifier = uuid.UUID(user_id)
    except ValueError as exc:
        raise api_error(404, "user_not_found", "User not found.") from exc
    target = db.get(User, identifier)
    if target is None:
        raise api_error(404, "user_not_found", "User not found.")
    if target.id == admin.id:
        if payload.is_active is False:
            raise api_error(409, "cannot_deactivate_self", "You cannot deactivate your own account.")
        if payload.role == "member":
            raise api_error(409, "cannot_demote_self", "You cannot remove your own admin role.")
    if payload.role is not None:
        target.role = payload.role
    if payload.is_active is not None:
        target.is_active = payload.is_active
    target.updated_at = datetime.now(UTC)
    db.commit()
    db.refresh(target)
    return {
        "data": {"user": _user_out(target)},
        "meta": {"served_at": iso_utc(datetime.now(UTC))},
    }


@router.get("/fetches", response_model=AdminEnvelope, summary="Recent provider fetch log")
def list_fetches(
    status: Literal["ok", "error"] | None = Query(default=None),
    limit: int = Query(default=100, ge=1, le=500),
    _: User = Depends(get_admin_user),
    db: Session = Depends(get_db),
) -> dict:
    statement = select(ProviderFetch).order_by(ProviderFetch.requested_at.desc()).limit(limit)
    if status:
        statement = statement.where(ProviderFetch.status == status)
    rows = db.execute(statement).scalars().all()
    return {
        "data": {
            "fetches": [
                {
                    "id": row.id,
                    "provider": row.provider,
                    "dataset": row.dataset,
                    "symbol": row.symbol,
                    "status": row.status,
                    "latency_ms": row.latency_ms,
                    "error_code": row.error_code,
                    "requested_at": iso_utc(row.requested_at),
                }
                for row in rows
            ]
        },
        "meta": {"count": len(rows), "limit": limit, "status": status},
    }
