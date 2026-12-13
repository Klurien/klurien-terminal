"""Server-side alert evaluation.

The browser never evaluates alerts. A background loop in the API process
acquires a PostgreSQL advisory lock, checks active rules against real quotes
through MarketService, and appends trigger events. Delivery is in-app only in
M2: there is no email or webhook transport, so events are stored with
`delivered = false` and surfaced through the API.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Any

from sqlalchemy import select, text
from sqlalchemy.orm import Session

from app.config import settings
from app.db import SessionLocal
from app.models import Alert, AlertEvent
from app.services.market import MarketService

logger = logging.getLogger(__name__)

ALERT_KINDS = ("price_above", "price_below", "pct_change_above", "pct_change_below")
_ALERT_LOCK_ID = 7_270_013
_MAX_ALERTS_PER_CYCLE = 200

QuoteFn = Callable[[str], dict[str, Any]]


def _decimal(value: float | None) -> Decimal | None:
    return None if value is None else Decimal(str(value))


def _observed(alert: Alert, price: float | None, change_pct: float | None) -> float | None:
    threshold = float(alert.threshold)
    if alert.kind == "price_above" and price is not None and price > threshold:
        return price
    if alert.kind == "price_below" and price is not None and price < threshold:
        return price
    if alert.kind == "pct_change_above" and change_pct is not None and change_pct > threshold:
        return change_pct
    if alert.kind == "pct_change_below" and change_pct is not None and change_pct <= -threshold:
        return change_pct
    return None


def _message(alert: Alert, observed: float, price: float | None, change_pct: float | None) -> str:
    threshold = float(alert.threshold)
    if alert.kind == "price_above":
        return f"{alert.symbol} price {price:.4f} rose above {threshold:.4f}"
    if alert.kind == "price_below":
        return f"{alert.symbol} price {price:.4f} fell below {threshold:.4f}"
    if alert.kind == "pct_change_above":
        return f"{alert.symbol} session change {change_pct:+.2f}% exceeded +{threshold:.2f}%"
    return f"{alert.symbol} session change {change_pct:+.2f}% fell below -{threshold:.2f}%"


def evaluate_alerts(
    db: Session,
    quote_fn: QuoteFn | None = None,
    now: datetime | None = None,
) -> list[AlertEvent]:
    """Evaluate active alerts once. Returns the events created."""
    moment = now or datetime.now(UTC)
    alerts = list(
        db.execute(
            select(Alert)
            .where(Alert.is_active.is_(True))
            .order_by(Alert.created_at)
            .limit(_MAX_ALERTS_PER_CYCLE)
        ).scalars()
    )
    if not alerts:
        return []

    service = MarketService(db)

    def default_quote(symbol: str) -> dict[str, Any]:
        envelope = service.get_quote(symbol)
        return {
            "price": envelope["data"]["price"],
            "change_pct": envelope["data"]["change_pct"],
            "provider": envelope["meta"]["provider"],
        }

    fetch = quote_fn or default_quote
    quotes: dict[str, Any] = {}
    events: list[AlertEvent] = []

    for alert in alerts:
        if alert.last_triggered_at is not None and moment - alert.last_triggered_at < timedelta(
            seconds=alert.cooldown_s
        ):
            continue
        if alert.symbol not in quotes:
            try:
                quotes[alert.symbol] = fetch(alert.symbol)
            except Exception as exc:  # one failed symbol must not stop the cycle
                quotes[alert.symbol] = exc
                logger.warning(
                    "Alert quote failed for %s: %s", alert.symbol, exc, extra={"symbol": alert.symbol}
                )
        quote = quotes[alert.symbol]
        if isinstance(quote, Exception) or not isinstance(quote, dict):
            continue

        price = quote.get("price")
        change_pct = quote.get("change_pct")
        observed = _observed(alert, price, change_pct)
        if observed is None:
            continue

        alert.last_triggered_at = moment
        event = AlertEvent(
            alert_id=alert.id,
            user_id=alert.user_id,
            triggered_at=moment,
            observed_value=_decimal(observed),
            quote_price=_decimal(price),
            change_pct=_decimal(change_pct),
            provider=quote.get("provider"),
            message=_message(alert, observed, price, change_pct),
            delivered=False,
        )
        db.add(event)
        events.append(event)

    if events:
        db.commit()
    return events


def run_evaluation_cycle() -> int:
    """One locked cycle, safe to call from a worker thread."""
    with SessionLocal() as db:
        locked = db.execute(text("SELECT pg_try_advisory_lock(:id)"), {"id": _ALERT_LOCK_ID}).scalar()
        if not locked:
            return 0
        try:
            return len(evaluate_alerts(db))
        finally:
            db.execute(text("SELECT pg_advisory_unlock(:id)"), {"id": _ALERT_LOCK_ID})
            db.commit()


async def alert_loop() -> None:
    while True:
        try:
            # The synchronous DB/provider work runs off the event loop.
            await asyncio.to_thread(run_evaluation_cycle)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 - a bad cycle must not kill the loop
            logger.exception("Alert evaluation cycle failed")
        await asyncio.sleep(settings.alert_eval_interval_s)
