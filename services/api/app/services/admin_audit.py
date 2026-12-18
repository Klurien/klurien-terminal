"""Append-only administrative audit trail.

Only mutating admin actions are recorded (role and active-status changes, from
the API or operator CLI). Actor and target emails are snapshotted so the record
stays readable if an account is later renamed or removed. Application code only
inserts rows here; there is no update or delete path.
"""

from __future__ import annotations

from typing import Any

from sqlalchemy.orm import Session

from app.logging import request_id_var
from app.models import AdminAuditEvent, User
from app.services.provenance import iso_utc


def record_admin_event(
    db: Session,
    *,
    action: str,
    actor: User | None = None,
    actor_email: str | None = None,
    target: User | None = None,
    payload: dict[str, Any] | None = None,
    request_id: str | None = None,
) -> AdminAuditEvent:
    resolved_request_id = request_id if request_id is not None else request_id_var.get()
    event = AdminAuditEvent(
        actor_user_id=actor.id if actor is not None else None,
        actor_email=actor.email if actor is not None else (actor_email or "system"),
        action=action,
        target_user_id=target.id if target is not None else None,
        target_email=target.email if target is not None else None,
        payload=payload or {},
        request_id=None if resolved_request_id in {"", "-"} else resolved_request_id,
    )
    db.add(event)
    return event


def audit_event_out(event: AdminAuditEvent) -> dict[str, Any]:
    return {
        "id": event.id,
        "actor_email": event.actor_email,
        "actor_user_id": str(event.actor_user_id) if event.actor_user_id else None,
        "action": event.action,
        "target_user_id": str(event.target_user_id) if event.target_user_id else None,
        "target_email": event.target_email,
        "payload": event.payload or {},
        "request_id": event.request_id if event.request_id not in {None, "", "-"} else None,
        "created_at": iso_utc(event.created_at),
    }
