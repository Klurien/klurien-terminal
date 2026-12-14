from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from decimal import Decimal

import pytest
from sqlalchemy import delete
from sqlalchemy.orm import Session

from app.api.routes import internal
from app.config import settings
from app.db import SessionLocal
from app.models import Alert, AlertEvent, User
from app.services.alerts import evaluate_alerts


@pytest.fixture(autouse=True)
def clean_alert_tables():
    """The test database is shared across runs; alert evaluation is global."""
    with SessionLocal() as db:
        db.execute(delete(AlertEvent))
        db.execute(delete(Alert))
        db.commit()
    yield


def make_user(db: Session) -> User:
    user = User(
        email=f"alerts-{uuid.uuid4().hex[:10]}@example.com",
        display_name="Alert Owner",
        password_hash="scrypt$fixture",
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return user


def make_alert(
    db: Session,
    user: User,
    *,
    symbol: str = "AAPL",
    kind: str = "price_above",
    threshold: float = 100.0,
    cooldown_s: int = 300,
    is_active: bool = True,
) -> Alert:
    alert = Alert(
        user_id=user.id,
        symbol=symbol,
        kind=kind,
        threshold=Decimal(str(threshold)),
        cooldown_s=cooldown_s,
        is_active=is_active,
    )
    db.add(alert)
    db.commit()
    db.refresh(alert)
    return alert


def quote(price: float = 150.0, change_pct: float = 2.0) -> dict:
    return {"price": price, "change_pct": change_pct, "provider": "fixture"}


def test_price_rule_triggers_once_and_respects_cooldown(db_session: Session) -> None:
    user = make_user(db_session)
    alert = make_alert(db_session, user, threshold=100.0)
    now = datetime.now(UTC)

    events = evaluate_alerts(db_session, quote_fn=lambda symbol: quote(150.0), now=now)
    assert len(events) == 1
    event = events[0]
    assert event.alert_id == alert.id
    assert event.observed_value == Decimal("150.0")
    assert event.provider == "fixture"
    assert event.delivered is False
    assert "rose above" in event.message

    db_session.refresh(alert)
    assert alert.last_triggered_at is not None

    # Inside the cooldown: no duplicate event, and no second quote call.
    calls: list[str] = []

    def counting_quote(symbol: str) -> dict:
        calls.append(symbol)
        return quote(150.0)

    assert evaluate_alerts(db_session, quote_fn=counting_quote, now=now + timedelta(seconds=10)) == []
    assert calls == []

    # After the cooldown the rule may trigger again.
    assert len(evaluate_alerts(db_session, quote_fn=counting_quote, now=now + timedelta(seconds=301))) == 1


def test_price_below_and_pct_rules(db_session: Session) -> None:
    user = make_user(db_session)
    make_alert(db_session, user, kind="price_below", threshold=200.0)
    make_alert(db_session, user, kind="pct_change_above", threshold=5.0)
    make_alert(db_session, user, kind="pct_change_below", threshold=2.0)
    now = datetime.now(UTC)

    # price 150 (<200), change -3% (not > +5, but <= -2)
    events = evaluate_alerts(db_session, quote_fn=lambda symbol: quote(150.0, -3.0), now=now)
    kinds = sorted(event.alert_id.hex for event in events)
    assert len(events) == 2
    assert len(kinds) == len(set(kinds))

    messages = " ".join(event.message for event in events)
    assert "fell below" in messages
    assert "fell below -2.00%" in messages


def test_threshold_not_met_produces_no_event(db_session: Session) -> None:
    user = make_user(db_session)
    make_alert(db_session, user, threshold=500.0)
    assert evaluate_alerts(db_session, quote_fn=lambda symbol: quote(150.0)) == []


def test_inactive_rule_is_skipped(db_session: Session) -> None:
    user = make_user(db_session)
    make_alert(db_session, user, threshold=100.0, is_active=False)
    assert evaluate_alerts(db_session, quote_fn=lambda symbol: quote(150.0)) == []


def test_quote_failure_does_not_stop_other_rules(db_session: Session) -> None:
    user = make_user(db_session)
    make_alert(db_session, user, symbol="BROKEN", threshold=1.0)
    make_alert(db_session, user, symbol="AAPL", threshold=1.0)

    def flaky(symbol: str) -> dict:
        if symbol == "BROKEN":
            raise RuntimeError("upstream down")
        return quote(150.0)

    events = evaluate_alerts(db_session, quote_fn=flaky)
    assert len(events) == 1
    assert events[0].user_id == user.id


def test_alert_api_crud_and_isolation(client) -> None:
    from tests.test_identity import register, unique_email

    owner_email = unique_email("alert-api")
    register(client, owner_email)
    created = client.post(
        "/api/v1/alerts",
        json={"symbol": "aapl", "kind": "price_above", "threshold": 250, "cooldown_s": 60},
    )
    assert created.status_code == 201, created.text
    alert = created.json()["data"]["alert"]
    assert alert["symbol"] == "AAPL"
    assert alert["kind"] == "price_above"
    assert alert["cooldown_s"] == 60
    assert alert["is_active"] is True

    listing = client.get("/api/v1/alerts")
    assert listing.status_code == 200
    assert listing.json()["data"]["alerts"][0]["id"] == alert["id"]
    assert listing.json()["meta"]["evaluation"] == "server_side"
    assert listing.json()["meta"]["delivery"] == "in_app_only"

    updated = client.put(f"/api/v1/alerts/{alert['id']}", json={"is_active": False})
    assert updated.status_code == 200
    assert updated.json()["data"]["alert"]["is_active"] is False

    events = client.get("/api/v1/alerts/events")
    assert events.status_code == 200
    assert events.json()["data"]["events"] == []
    assert "in-app" in events.json()["meta"]["note"]

    invalid_kind = client.post("/api/v1/alerts", json={"symbol": "AAPL", "kind": "moon", "threshold": 1})
    assert invalid_kind.status_code == 422

    invalid_symbol = client.post(
        "/api/v1/alerts", json={"symbol": "bad symbol", "kind": "price_above", "threshold": 1}
    )
    assert invalid_symbol.status_code == 422
    assert invalid_symbol.json()["error"]["code"] == "invalid_symbol"

    # Another user cannot see, modify or delete it.
    client.post("/api/v1/auth/logout")
    register(client, unique_email("alert-intruder"))
    assert client.get("/api/v1/alerts").json()["data"]["alerts"] == []
    assert client.put(f"/api/v1/alerts/{alert['id']}", json={"is_active": True}).status_code == 404
    assert client.delete(f"/api/v1/alerts/{alert['id']}").status_code == 404

    # The owner can still delete it after signing back in.
    client.post("/api/v1/auth/logout")
    login = client.post(
        "/api/v1/auth/login", json={"email": owner_email, "password": "correct-horse-battery"}
    )
    assert login.status_code == 200
    deleted = client.delete(f"/api/v1/alerts/{alert['id']}")
    assert deleted.status_code == 200
    assert deleted.json()["data"]["deleted"] == alert["id"]


def test_internal_alert_cron_requires_configuration(client, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "cron_secret", None)
    response = client.post("/api/v1/internal/alerts/evaluate")
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "cron_not_configured"


def test_internal_alert_cron_rejects_wrong_secret(client, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "cron_secret", "test-cron-secret")
    missing = client.post("/api/v1/internal/alerts/evaluate")
    assert missing.status_code == 401
    assert missing.json()["error"]["code"] == "invalid_cron_secret"
    wrong = client.post(
        "/api/v1/internal/alerts/evaluate",
        headers={"Authorization": "Bearer not-the-secret"},
    )
    assert wrong.status_code == 401


def test_internal_alert_cron_runs_one_cycle(client, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "cron_secret", "test-cron-secret")
    monkeypatch.setattr(internal, "run_evaluation_cycle", lambda: 3)
    response = client.get(
        "/api/v1/internal/alerts/evaluate",
        headers={"Authorization": "Bearer test-cron-secret"},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["data"]["events_created"] == 3
    assert body["meta"]["scheduler"] == "external"
    assert body["meta"]["delivery"] == "in_app_only"

    # Operators can also invoke the same guarded operation with POST.
    assert (
        client.post(
            "/api/v1/internal/alerts/evaluate",
            headers={"Authorization": "Bearer test-cron-secret"},
        ).status_code
        == 200
    )


def test_unauthenticated_alert_access(client) -> None:
    assert client.get("/api/v1/alerts").status_code == 401
    assert client.get("/api/v1/alerts/events").status_code == 401
    assert (
        client.post(
            "/api/v1/alerts", json={"symbol": "AAPL", "kind": "price_above", "threshold": 1}
        ).status_code
        == 401
    )
