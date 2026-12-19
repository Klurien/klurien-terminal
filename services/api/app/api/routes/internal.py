"""Internal, secret-protected operations called by a scheduler.

These routes are deliberately not user-authenticated: they are for a platform
cron (or an operator) and require a bearer secret. When no secret is configured
they refuse to run instead of silently exposing an unauthenticated trigger.
"""

from __future__ import annotations

import secrets
from datetime import UTC, datetime

from fastapi import APIRouter, Request

from app.config import settings
from app.services.alerts import run_evaluation_cycle
from app.services.auth import api_error
from app.services.execution.reconciler import run_reconciliation_cycle
from app.services.provenance import iso_utc

router = APIRouter(prefix="/internal", tags=["internal"])


def _require_cron_secret(request: Request) -> None:
    configured = (settings.cron_secret or "").strip()
    if not configured:
        raise api_error(
            503,
            "cron_not_configured",
            "Scheduled operations are not configured. Set CRON_SECRET on the API and "
            "call this route with 'Authorization: Bearer <secret>'.",
        )
    supplied = request.headers.get("authorization", "")
    if not secrets.compare_digest(supplied, f"Bearer {configured}"):
        raise api_error(401, "invalid_cron_secret", "A valid cron bearer secret is required.")


@router.api_route(
    "/execution/reconcile",
    methods=["GET", "POST"],
    summary="Reconcile unresolved execution intents once (scheduler)",
)
def reconcile_execution_once(request: Request) -> dict:
    _require_cron_secret(request)
    counts = run_reconciliation_cycle()
    return {
        "data": counts,
        "meta": {
            "dataset": "execution.reconciliation",
            "served_at": iso_utc(datetime.now(UTC)),
            "scheduler": "external",
            "lock": "postgres advisory",
        },
    }


@router.api_route(
    "/alerts/evaluate",
    methods=["GET", "POST"],
    summary="Evaluate active alert rules once (scheduler)",
)
def evaluate_alerts_once(request: Request) -> dict:
    _require_cron_secret(request)
    created = run_evaluation_cycle()
    now = datetime.now(UTC)
    return {
        "data": {"events_created": created},
        "meta": {
            "dataset": "alerts.evaluation",
            "served_at": iso_utc(now),
            "scheduler": "external",
            "delivery": "in_app_only",
        },
    }
