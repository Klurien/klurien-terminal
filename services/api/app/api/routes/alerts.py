from __future__ import annotations

import uuid
from datetime import UTC, datetime
from decimal import Decimal

from fastapi import APIRouter, Depends, Query
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.config import settings
from app.db import get_db
from app.models import Alert, AlertEvent, User
from app.schemas import (
    AlertCreate,
    AlertEventOut,
    AlertEventsEnvelope,
    AlertsEnvelope,
    AlertUpdate,
)
from app.services.auth import api_error, get_current_user, get_write_user, validate_symbol
from app.services.provenance import iso_utc

router = APIRouter(prefix="/alerts", tags=["alerts"])

MAX_ALERTS = 50


def _out(alert: Alert) -> dict:
    return {
        "id": str(alert.id),
        "symbol": alert.symbol,
        "kind": alert.kind,
        "threshold": float(alert.threshold),
        "cooldown_s": alert.cooldown_s,
        "is_active": alert.is_active,
        "last_triggered_at": iso_utc(alert.last_triggered_at),
        "created_at": iso_utc(alert.created_at) or "",
    }


def _envelope(alert: Alert) -> dict:
    return {
        "data": {"alert": _out(alert)},
        "meta": {"served_at": iso_utc(datetime.now(UTC))},
    }


def _owned(db: Session, user: User, alert_id: str) -> Alert:
    try:
        identifier = uuid.UUID(alert_id)
    except ValueError as exc:
        raise api_error(404, "alert_not_found", "Alert not found.") from exc
    alert = db.execute(
        select(Alert).where(Alert.id == identifier, Alert.user_id == user.id)
    ).scalar_one_or_none()
    if alert is None:
        raise api_error(404, "alert_not_found", "Alert not found.")
    return alert


@router.get("", response_model=AlertsEnvelope, summary="List the signed-in user's alerts")
def list_alerts(user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    alerts = list(
        db.execute(select(Alert).where(Alert.user_id == user.id).order_by(Alert.created_at.desc())).scalars()
    )
    return {
        "data": {"alerts": [_out(alert) for alert in alerts]},
        "meta": {
            "count": len(alerts),
            "evaluation": "server_side",
            "delivery": "in_app_only",
            "scheduler_enabled": settings.alerts_enabled,
            "interval_s": settings.alert_eval_interval_s,
            "served_at": iso_utc(datetime.now(UTC)),
        },
    }


@router.post("", response_model=AlertsEnvelope, status_code=201, summary="Create an alert rule")
def create_alert(
    payload: AlertCreate,
    user: User = Depends(get_write_user),
    db: Session = Depends(get_db),
) -> dict:
    count = db.execute(select(func.count()).select_from(Alert).where(Alert.user_id == user.id)).scalar_one()
    if count >= MAX_ALERTS:
        raise api_error(409, "alert_limit", f"At most {MAX_ALERTS} alerts are allowed.")
    alert = Alert(
        user_id=user.id,
        symbol=validate_symbol(payload.symbol),
        kind=payload.kind,
        threshold=Decimal(str(payload.threshold)),
        cooldown_s=payload.cooldown_s,
    )
    db.add(alert)
    db.commit()
    db.refresh(alert)
    return _envelope(alert)


@router.get(
    "/events",
    response_model=AlertEventsEnvelope,
    summary="Recent alert trigger events for the signed-in user",
)
def list_events(
    limit: int = Query(default=50, ge=1, le=200),
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    rows = db.execute(
        select(AlertEvent, Alert.symbol, Alert.kind)
        .join(Alert, Alert.id == AlertEvent.alert_id)
        .where(AlertEvent.user_id == user.id)
        .order_by(AlertEvent.triggered_at.desc())
        .limit(limit)
    ).all()
    events = [
        AlertEventOut(
            id=event.id,
            alert_id=str(event.alert_id),
            symbol=symbol,
            kind=kind,
            triggered_at=iso_utc(event.triggered_at) or "",
            observed_value=float(event.observed_value) if event.observed_value is not None else None,
            quote_price=float(event.quote_price) if event.quote_price is not None else None,
            change_pct=float(event.change_pct) if event.change_pct is not None else None,
            provider=event.provider,
            message=event.message,
            delivered=event.delivered,
        )
        for event, symbol, kind in rows
    ]
    return {
        "data": {"events": [event.model_dump() for event in events]},
        "meta": {
            "count": len(events),
            "delivery": "in_app_only",
            "note": "No email or webhook transport is configured; events are stored and shown in-app.",
            "served_at": iso_utc(datetime.now(UTC)),
        },
    }


@router.put("/{alert_id}", response_model=AlertsEnvelope, summary="Update an alert rule")
def update_alert(
    alert_id: str,
    payload: AlertUpdate,
    user: User = Depends(get_write_user),
    db: Session = Depends(get_db),
) -> dict:
    alert = _owned(db, user, alert_id)
    if payload.threshold is not None:
        alert.threshold = Decimal(str(payload.threshold))
    if payload.cooldown_s is not None:
        alert.cooldown_s = payload.cooldown_s
    if payload.is_active is not None:
        alert.is_active = payload.is_active
    alert.updated_at = datetime.now(UTC)
    db.commit()
    db.refresh(alert)
    return _envelope(alert)


@router.delete("/{alert_id}", response_model=AlertsEnvelope, summary="Delete an alert rule")
def delete_alert(
    alert_id: str,
    user: User = Depends(get_write_user),
    db: Session = Depends(get_db),
) -> dict:
    alert = _owned(db, user, alert_id)
    db.delete(alert)
    db.commit()
    return {
        "data": {"deleted": alert_id},
        "meta": {"served_at": iso_utc(datetime.now(UTC))},
    }
