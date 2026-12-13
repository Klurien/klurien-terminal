"""Data freshness derived from the provider fetch log.

Health answers "is the provider reachable now?"; freshness answers "when did we
last actually receive data from it?". Both are needed before an analyst should
trust a panel.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.models import ProviderFetch
from app.services.provenance import iso_utc

# A provider with no successful fetch in this window is reported as stale.
DEFAULT_STALE_AFTER_S = 900


def provider_freshness(db: Session, stale_after_s: int = DEFAULT_STALE_AFTER_S) -> dict[str, dict[str, Any]]:
    now = datetime.now(UTC)
    latest: dict[str, ProviderFetch] = {}
    for row in db.execute(
        select(ProviderFetch)
        .distinct(ProviderFetch.provider)
        .order_by(ProviderFetch.provider, ProviderFetch.requested_at.desc())
    ).scalars():
        latest[row.provider] = row

    last_success = {
        provider: requested_at
        for provider, requested_at in db.execute(
            select(ProviderFetch.provider, func.max(ProviderFetch.requested_at))
            .where(ProviderFetch.status == "ok")
            .group_by(ProviderFetch.provider)
        ).all()
    }

    output: dict[str, dict[str, Any]] = {}
    for provider, row in latest.items():
        success_at = last_success.get(provider)
        age_s = int((now - success_at).total_seconds()) if success_at else None
        if age_s is None:
            status = "unknown"
        elif age_s <= stale_after_s:
            status = "fresh"
        else:
            status = "stale"
        output[provider] = {
            "status": status,
            "last_attempt_at": iso_utc(row.requested_at),
            "last_attempt_status": row.status,
            "last_success_at": iso_utc(success_at),
            "age_s": age_s,
            "stale_after_s": stale_after_s,
            "latency_ms": row.latency_ms,
            "last_error_code": row.error_code,
        }
    return output
