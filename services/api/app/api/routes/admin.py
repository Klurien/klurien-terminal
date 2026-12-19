from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from typing import Literal

from fastapi import APIRouter, Depends, Query
from sqlalchemy import func, select, text
from sqlalchemy.orm import Session

from app.db import get_db
from app.models import (
    AdminAuditEvent,
    Alert,
    AlertEvent,
    ApiKey,
    BarSet,
    ExecutionAlert,
    MainnetAuthorization,
    PriceBar,
    ProviderFetch,
    SavedWorkspace,
    User,
    UserSession,
    Watchlist,
)
from app.schemas import AdminEnvelope, AdminUserPatch, MainnetAuthorizationCreate
from app.services.admin_audit import audit_event_out, record_admin_event
from app.services.auth import api_error, get_admin_user
from app.services.execution.alerts import alert_out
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


def _mainnet_authorization_out(row: MainnetAuthorization, user: User | None = None) -> dict:
    return {
        "id": str(row.id),
        "user_id": str(row.user_id),
        "user_email": user.email if user is not None else None,
        "scope": row.scope,
        "acknowledged_gates": row.acknowledged_gates or [],
        "note": row.note,
        "created_by": str(row.created_by) if row.created_by else None,
        "authorized_at": iso_utc(row.authorized_at),
        "revoked_at": iso_utc(row.revoked_at),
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
            "audit": {
                "events": count(AdminAuditEvent),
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
    role_change = payload.role is not None and payload.role != target.role
    status_change = payload.is_active is not None and payload.is_active != target.is_active
    if not role_change and not status_change:
        return {
            "data": {"user": _user_out(target)},
            "meta": {"served_at": iso_utc(datetime.now(UTC)), "changed": False},
        }
    if role_change:
        assert payload.role is not None
        previous_role = target.role
        target.role = payload.role
        record_admin_event(
            db,
            action="user.role_changed",
            actor=admin,
            target=target,
            payload={"from": previous_role, "to": payload.role},
        )
    if status_change:
        assert payload.is_active is not None
        previous_active = target.is_active
        target.is_active = payload.is_active
        record_admin_event(
            db,
            action="user.status_changed",
            actor=admin,
            target=target,
            payload={"from": previous_active, "to": payload.is_active},
        )
    target.updated_at = datetime.now(UTC)
    db.commit()
    db.refresh(target)
    return {
        "data": {"user": _user_out(target)},
        "meta": {"served_at": iso_utc(datetime.now(UTC)), "changed": True},
    }


@router.get(
    "/mainnet-authorizations",
    response_model=AdminEnvelope,
    summary="List mainnet execution authorizations",
)
def list_mainnet_authorizations(
    include_revoked: bool = Query(default=False),
    _: User = Depends(get_admin_user),
    db: Session = Depends(get_db),
) -> dict:
    statement = select(MainnetAuthorization).order_by(MainnetAuthorization.authorized_at.desc())
    if not include_revoked:
        statement = statement.where(MainnetAuthorization.revoked_at.is_(None))
    rows = db.execute(statement.limit(200)).scalars().all()
    user_ids = {row.user_id for row in rows}
    users = (
        {user.id: user for user in db.execute(select(User).where(User.id.in_(user_ids))).scalars()}
        if user_ids
        else {}
    )
    return {
        "data": {"authorizations": [_mainnet_authorization_out(row, users.get(row.user_id)) for row in rows]},
        "meta": {"served_at": iso_utc(datetime.now(UTC)), "count": len(rows)},
    }


@router.post(
    "/mainnet-authorizations",
    response_model=AdminEnvelope,
    status_code=201,
    summary="Authorize a user for real-money mainnet execution",
)
def create_mainnet_authorization(
    payload: MainnetAuthorizationCreate,
    admin: User = Depends(get_admin_user),
    db: Session = Depends(get_db),
) -> dict:
    try:
        target_id = uuid.UUID(payload.user_id)
    except ValueError as exc:
        raise api_error(404, "user_not_found", "User not found.") from exc
    target = db.get(User, target_id)
    if target is None:
        raise api_error(404, "user_not_found", "User not found.")
    existing = db.execute(
        select(MainnetAuthorization).where(
            MainnetAuthorization.user_id == target.id,
            MainnetAuthorization.revoked_at.is_(None),
        )
    ).scalar_one_or_none()
    if existing is not None:
        raise api_error(
            409,
            "mainnet_already_authorized",
            "This user already has an active mainnet authorization.",
        )
    authorization = MainnetAuthorization(
        user_id=target.id,
        scope="owner_operated",
        acknowledged_gates=payload.acknowledged_gates,
        note=payload.note,
        created_by=admin.id,
    )
    db.add(authorization)
    db.flush()
    record_admin_event(
        db,
        action="execution.mainnet_authorized",
        actor=admin,
        target=target,
        payload={
            "authorization_id": str(authorization.id),
            "scope": authorization.scope,
            "acknowledged_gates": payload.acknowledged_gates,
            "note": payload.note,
        },
    )
    db.commit()
    db.refresh(authorization)
    return {
        "data": {"authorization": _mainnet_authorization_out(authorization, target)},
        "meta": {"served_at": iso_utc(datetime.now(UTC))},
    }


@router.delete(
    "/mainnet-authorizations/{authorization_id}",
    response_model=AdminEnvelope,
    summary="Revoke a mainnet execution authorization",
)
def revoke_mainnet_authorization(
    authorization_id: str,
    admin: User = Depends(get_admin_user),
    db: Session = Depends(get_db),
) -> dict:
    try:
        identifier = uuid.UUID(authorization_id)
    except ValueError as exc:
        raise api_error(404, "authorization_not_found", "Authorization not found.") from exc
    authorization = db.get(MainnetAuthorization, identifier)
    if authorization is None:
        raise api_error(404, "authorization_not_found", "Authorization not found.")
    if authorization.revoked_at is not None:
        raise api_error(409, "authorization_already_revoked", "Authorization is already revoked.")
    target = db.get(User, authorization.user_id)
    authorization.revoked_at = datetime.now(UTC)
    authorization.revoked_by = admin.id
    record_admin_event(
        db,
        action="execution.mainnet_revoked",
        actor=admin,
        target=target,
        payload={"authorization_id": str(authorization.id)},
    )
    db.commit()
    db.refresh(authorization)
    return {
        "data": {"authorization": _mainnet_authorization_out(authorization, target)},
        "meta": {"served_at": iso_utc(datetime.now(UTC))},
    }


@router.get(
    "/execution-alerts",
    response_model=AdminEnvelope,
    summary="List execution integrity alerts",
)
def list_execution_alerts(
    status: Literal["open", "acknowledged", "resolved"] | None = Query(default=None),
    limit: int = Query(default=100, ge=1, le=500),
    _: User = Depends(get_admin_user),
    db: Session = Depends(get_db),
) -> dict:
    statement = select(ExecutionAlert).order_by(ExecutionAlert.id.desc()).limit(limit)
    if status:
        statement = statement.where(ExecutionAlert.status == status)
    rows = db.execute(statement).scalars().all()
    counts = dict(
        db.execute(select(ExecutionAlert.status, func.count()).group_by(ExecutionAlert.status)).all()
    )
    return {
        "data": {"alerts": [alert_out(row) for row in rows]},
        "meta": {
            "counts": counts,
            "status": status,
            "served_at": iso_utc(datetime.now(UTC)),
        },
    }


@router.post(
    "/execution-alerts/{alert_id}/resolve",
    response_model=AdminEnvelope,
    summary="Resolve an execution integrity alert",
)
def resolve_execution_alert(
    alert_id: int,
    admin: User = Depends(get_admin_user),
    db: Session = Depends(get_db),
) -> dict:
    alert = db.get(ExecutionAlert, alert_id)
    if alert is None:
        raise api_error(404, "execution_alert_not_found", "Execution alert not found.")
    if alert.status == "resolved":
        raise api_error(409, "execution_alert_already_resolved", "Alert is already resolved.")
    previous = alert.status
    alert.status = "resolved"
    alert.updated_at = datetime.now(UTC)
    record_admin_event(
        db,
        action="execution.alert_resolved",
        actor=admin,
        payload={"alert_id": alert.id, "kind": alert.kind, "previous_status": previous},
    )
    db.commit()
    db.refresh(alert)
    return {
        "data": {"alert": alert_out(alert)},
        "meta": {"served_at": iso_utc(datetime.now(UTC))},
    }


@router.get("/audit", response_model=AdminEnvelope, summary="List administrative audit events")
def list_audit_events(
    action: str | None = Query(default=None, max_length=64),
    target_user_id: str | None = Query(default=None, max_length=36),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    _: User = Depends(get_admin_user),
    db: Session = Depends(get_db),
) -> dict:
    statement = select(AdminAuditEvent)
    count_statement = select(func.count()).select_from(AdminAuditEvent)
    conditions = []
    if action:
        conditions.append(AdminAuditEvent.action == action)
    if target_user_id:
        try:
            target_uuid = uuid.UUID(target_user_id)
        except ValueError as exc:
            raise api_error(422, "invalid_target_user_id", "target_user_id must be a UUID.") from exc
        conditions.append(AdminAuditEvent.target_user_id == target_uuid)
    if conditions:
        statement = statement.where(*conditions)
        count_statement = count_statement.where(*conditions)
    total = db.execute(count_statement).scalar_one()
    events = (
        db.execute(statement.order_by(AdminAuditEvent.id.desc()).offset(offset).limit(limit)).scalars().all()
    )
    return {
        "data": {"events": [audit_event_out(event) for event in events]},
        "meta": {
            "total": total,
            "limit": limit,
            "offset": offset,
            "append_only": True,
            "served_at": iso_utc(datetime.now(UTC)),
        },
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
