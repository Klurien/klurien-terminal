"""Persistent execution alerts.

Alerts are written in the same transaction as the state change they describe,
so an anomaly can never be lost to a failed commit. They are deduplicated per
(intent, kind) while open and are surfaced to administrators through the API.
External paging is deliberately out of scope: this is the durable inbox, not a
notification channel.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import ExecutionAlert

SEVERITIES = {"critical", "high", "medium", "low"}


def record_execution_alert(
    db: Session,
    *,
    kind: str,
    severity: str,
    message: str,
    intent_id: uuid.UUID | None = None,
    payload: dict[str, Any] | None = None,
) -> ExecutionAlert:
    if severity not in SEVERITIES:
        raise ValueError(f"unknown execution alert severity '{severity}'")
    now = datetime.now(UTC)
    existing: ExecutionAlert | None = None
    if intent_id is not None:
        existing = db.execute(
            select(ExecutionAlert).where(
                ExecutionAlert.intent_id == intent_id,
                ExecutionAlert.kind == kind,
                ExecutionAlert.status == "open",
            )
        ).scalar_one_or_none()
    if existing is not None:
        existing.message = message
        existing.payload = payload or {}
        existing.updated_at = now
        return existing
    alert = ExecutionAlert(
        intent_id=intent_id,
        kind=kind,
        severity=severity,
        message=message,
        payload=payload or {},
        status="open",
    )
    db.add(alert)
    return alert


def alert_out(alert: ExecutionAlert) -> dict[str, Any]:
    return {
        "id": alert.id,
        "intent_id": str(alert.intent_id) if alert.intent_id else None,
        "kind": alert.kind,
        "severity": alert.severity,
        "message": alert.message,
        "payload": alert.payload or {},
        "status": alert.status,
        "created_at": alert.created_at.isoformat() if alert.created_at else None,
        "updated_at": alert.updated_at.isoformat() if alert.updated_at else None,
    }
