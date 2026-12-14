from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import delete, select, update
from sqlalchemy.orm import Session

from app.models import BarSet, ResearchRun, ResearchRunSource, User
from app.services.market import MarketService
from app.services.retention import prune_intraday_bar_sets
from tests.test_resilience import WorkingProvider


def _cleanup(db: Session, email: str) -> None:
    run_ids = select(ResearchRun.id).join(User, User.id == ResearchRun.user_id).where(User.email == email)
    db.execute(delete(ResearchRun).where(ResearchRun.id.in_(run_ids)))
    db.execute(delete(User).where(User.email == email))
    db.execute(delete(BarSet).where(BarSet.symbol.in_(("RETKEEP", "RETDEL"))))
    db.commit()


def test_prune_keeps_research_referenced_snapshots(db_session: Session) -> None:
    email = f"retention-{uuid.uuid4()}@example.com"
    _cleanup(db_session, email)
    service = MarketService(db_session)
    provider = WorkingProvider()
    kept = service._store_ohlcv(provider.ohlcv("RETKEEP", "1m", "1d"), provider, None)
    deleted = service._store_ohlcv(provider.ohlcv("RETDEL", "1m", "1d"), provider, None)
    old = datetime.now(UTC) - timedelta(days=10)
    db_session.execute(
        update(BarSet).where(BarSet.symbol.in_(("RETKEEP", "RETDEL"))).values(retrieved_at=old)
    )

    user = User(email=email, display_name="Retention", password_hash="not-a-real-hash")
    db_session.add(user)
    db_session.flush()
    run = ResearchRun(
        user_id=user.id,
        kind="quant_analysis",
        title="Retention fixture",
        status="completed",
        engine="quant",
        engine_version="1.1.0",
        result_hash="sha256:fixture",
    )
    db_session.add(run)
    db_session.flush()
    db_session.add(
        ResearchRunSource(
            run_id=run.id,
            ordinal=0,
            source_type="market.ohlcv",
            label="RETKEEP",
            provider="fake",
            bar_set_id=kept["meta"]["bar_set_id"],
        )
    )
    db_session.commit()

    result = prune_intraday_bar_sets(db_session, older_than_days=7)
    assert result["deleted"] >= 1

    remaining = set(
        db_session.execute(select(BarSet.id).where(BarSet.symbol.in_(("RETKEEP", "RETDEL")))).scalars().all()
    )
    assert kept["meta"]["bar_set_id"] in remaining
    assert deleted["meta"]["bar_set_id"] not in remaining
    _cleanup(db_session, email)


def test_prune_rejects_non_positive_window(db_session: Session) -> None:
    try:
        prune_intraday_bar_sets(db_session, older_than_days=0)
    except ValueError as exc:
        assert "at least 1" in str(exc)
    else:  # pragma: no cover - defensive
        raise AssertionError("Expected ValueError")
