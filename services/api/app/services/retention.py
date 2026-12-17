"""Retention for high-frequency bar sets.

Auto-refreshing intraday charts append immutable snapshots. Most are useful
for a short window only, but a snapshot referenced by a research run is
evidence and must never be deleted. This module prunes unreferenced intraday
sets in bounded batches; daily and higher intervals are kept.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from app.models import BarSet, ResearchRunSource

INTRADAY_INTERVALS = ("1h", "15m", "5m", "1m", "45s", "15s", "10s")


def prune_intraday_bar_sets(
    db: Session,
    *,
    older_than_days: int = 7,
    batch_size: int = 500,
) -> dict[str, Any]:
    if older_than_days < 1:
        raise ValueError("older_than_days must be at least 1")
    cutoff = datetime.now(UTC) - timedelta(days=older_than_days)
    referenced = select(ResearchRunSource.bar_set_id).where(ResearchRunSource.bar_set_id.is_not(None))
    # Lock the candidate rows first. A concurrent research run takes a KEY
    # SHARE lock on the bar set it pins, so this FOR UPDATE waits for that
    # transaction to commit instead of racing past it.
    ids = list(
        db.execute(
            select(BarSet.id)
            .where(
                BarSet.interval.in_(INTRADAY_INTERVALS),
                BarSet.retrieved_at < cutoff,
                BarSet.id.not_in(referenced),
            )
            .order_by(BarSet.retrieved_at)
            .limit(max(1, batch_size))
            .with_for_update(skip_locked=True)
        )
        .scalars()
        .all()
    )
    pinned: set[int] = set()
    if ids:
        # Re-check after acquiring the locks: a run may have pinned one of
        # these between the first SELECT and the lock acquisition.
        pinned = set(
            db.execute(select(ResearchRunSource.bar_set_id).where(ResearchRunSource.bar_set_id.in_(ids)))
            .scalars()
            .all()
        )
        ids = [bar_set_id for bar_set_id in ids if bar_set_id not in pinned]
    if ids:
        # price_bars has ON DELETE CASCADE; research references are excluded
        # above, so no reproducibility link can be nulled by this delete.
        db.execute(delete(BarSet).where(BarSet.id.in_(ids)))
    if ids or pinned:
        db.commit()
    return {
        "deleted": len(ids),
        "cutoff": cutoff.isoformat(),
        "intervals": list(INTRADAY_INTERVALS),
        "batch_size": batch_size,
        "protected": "bar sets referenced by research_run_sources",
    }
