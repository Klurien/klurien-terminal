"""Persistent reconciliation for unresolved execution intents.

A submission that the browser reported (``submitted``) or that was ambiguous
(``submission_unknown``) must converge to a venue-confirmed state without a
human clicking "reconcile". This module provides:

- ``reconcile_pending``: one idempotent pass over old, unresolved intents;
- ``run_reconciliation_cycle``: the same pass under a Postgres advisory lock,
  safe to run from several serverless instances or a scheduler;
- ``reconciliation_loop``: an optional in-process loop for long-running
  deployments (disabled by default on serverless).

It never signs and never submits: it only reads public venue order status and
updates Klurien's own records.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import UTC, datetime, timedelta

from sqlalchemy import select, text
from sqlalchemy.orm import Session

from app.config import settings
from app.db import SessionLocal
from app.models import OrderIntent, User
from app.services.execution.adapters import get_adapter
from app.services.execution.alerts import record_execution_alert
from app.services.execution.contracts import VenueAdapterError
from app.services.execution.intents import RECONCILABLE_STATUSES, reconcile_intent

logger = logging.getLogger(__name__)

# Arbitrary but stable; must not collide with the schema/alert locks.
RECONCILE_ADVISORY_LOCK = 721_003

UNRESOLVED_STATUSES = {"submitted", "submission_unknown"}


def reconcile_pending(
    db: Session,
    *,
    limit: int | None = None,
    min_age_s: int | None = None,
) -> dict:
    """Reconcile a bounded batch of old, unresolved intents.

    Returns counts, never raises for a single bad intent: one venue failure
    must not stop the batch. All state changes go through ``reconcile_intent``,
    which serializes on the intent row and never downgrades a terminal state.
    """
    now = datetime.now(UTC)
    batch = settings.execution_reconcile_batch_size if limit is None else limit
    min_age = settings.execution_reconcile_min_age_s if min_age_s is None else min_age_s
    cutoff = now - timedelta(seconds=min_age)

    rows = list(
        db.execute(
            select(OrderIntent)
            .where(
                OrderIntent.status.in_(tuple(RECONCILABLE_STATUSES)),
                OrderIntent.updated_at <= cutoff,
            )
            .order_by(OrderIntent.updated_at.asc())
            .limit(batch)
        )
        .scalars()
        .all()
    )
    counts = {
        "scanned": len(rows),
        "reconciled": 0,
        "unavailable": 0,
        "errors": 0,
        "unresolved_alerts": 0,
        "skipped": 0,
    }
    for intent in rows:
        user = db.get(User, intent.user_id)
        if user is None:
            counts["skipped"] += 1
            continue
        try:
            adapter = get_adapter(intent.venue, intent.network)
            updated = reconcile_intent(db, user, str(intent.id), adapter=adapter, _intent=intent)
        except VenueAdapterError as exc:
            db.rollback()
            counts["errors"] += 1
            record_execution_alert(
                db,
                kind="reconciler_adapter_error",
                severity="high",
                message="The background reconciler could not build a venue adapter.",
                intent_id=intent.id,
                payload={"code": exc.code, "message": exc.message, "network": intent.network},
            )
            db.commit()
            continue
        except Exception:  # noqa: BLE001 - isolate one intent from the batch
            db.rollback()
            counts["errors"] += 1
            logger.exception("Reconciliation failed for intent %s", intent.id)
            record_execution_alert(
                db,
                kind="reconciler_error",
                severity="high",
                message="The background reconciler raised while processing this intent.",
                intent_id=intent.id,
            )
            db.commit()
            continue

        reconciliation_status = (updated.reconciliation or {}).get("status")
        if reconciliation_status == "unavailable":
            counts["unavailable"] += 1
        else:
            counts["reconciled"] += 1

        if updated.status in UNRESOLVED_STATUSES:
            updated_at = updated.updated_at
            if updated_at.tzinfo is None:
                updated_at = updated_at.replace(tzinfo=UTC)
            age_s = (datetime.now(UTC) - updated_at).total_seconds()
            if age_s >= settings.execution_unknown_alert_after_s:
                record_execution_alert(
                    db,
                    kind="submission_unresolved",
                    severity="high",
                    message=(
                        "A submitted order has remained unresolved beyond the alert "
                        "threshold and needs venue investigation."
                    ),
                    intent_id=updated.id,
                    payload={
                        "status": updated.status,
                        "age_s": round(age_s),
                        "reconciliation": updated.reconciliation,
                    },
                )
                counts["unresolved_alerts"] += 1
                db.commit()
    return counts


def run_reconciliation_cycle(*, limit: int | None = None) -> dict:
    """Run one reconciliation pass under a cross-process advisory lock."""
    with SessionLocal() as db:
        acquired = db.execute(
            text("SELECT pg_try_advisory_lock(:key)"), {"key": RECONCILE_ADVISORY_LOCK}
        ).scalar()
        if not acquired:
            return {"skipped": "another_reconciliation_cycle_is_running"}
        try:
            return reconcile_pending(db, limit=limit)
        finally:
            db.execute(text("SELECT pg_advisory_unlock(:key)"), {"key": RECONCILE_ADVISORY_LOCK})
            db.commit()


async def reconciliation_loop() -> None:
    while True:
        try:
            counts = await asyncio.to_thread(run_reconciliation_cycle)
            if counts.get("scanned"):
                logger.info("Execution reconciliation cycle", extra={"counts": counts})
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 - a bad cycle must not kill the loop
            logger.exception("Execution reconciliation cycle failed")
        await asyncio.sleep(settings.execution_reconcile_interval_s)
