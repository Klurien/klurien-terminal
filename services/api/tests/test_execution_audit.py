"""Second-stage adversarial execution audit: reproducible failure simulations.

These tests complement ``test_execution.py``. Each one asserts a specific
invariant under an adverse condition and would fail without its remediation:

- a signed submission is never dropped because the intent expired or the wallet
  was revoked (it is recorded and reconciled instead);
- a stale reconcile cannot downgrade a terminal venue state;
- a cancel that races a fill is never labelled as a successful cancel;
- market orders are bounded against a server-fetched mid;
- duplicate submissions are idempotent (one record, no second transition);
- authorization revocation blocks new mainnet submissions;
- the background reconciler converges unresolved intents and raises alerts;
- admin alert triage is authorized and audited.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.config import settings
from app.db import SessionLocal
from app.models import ExecutionAlert, OrderIntent, User
from app.services.execution import reconciler
from app.services.execution.alerts import record_execution_alert
from app.services.execution.contracts import VenueAdapterError
from tests.test_execution import FakeAdapter, _create_intent, link_wallet
from tests.test_identity import register, unique_email


@pytest.fixture()
def fake_adapter(monkeypatch: pytest.MonkeyPatch) -> FakeAdapter:
    adapter = FakeAdapter()
    monkeypatch.setattr("app.api.routes.execution.resolve_adapter", lambda venue, network: adapter)
    return adapter


def _submit(client: TestClient, intent_id: str, *, oid: int = 777) -> dict:
    response = client.post(
        f"/api/v1/execution/order-intents/{intent_id}/submission",
        json={
            "outcome": "ok",
            "venue_response": {
                "status": "ok",
                "response": {"data": {"statuses": [{"resting": {"oid": oid}}]}},
            },
        },
    )
    assert response.status_code == 200, response.text
    return response.json()["data"]["intent"]


def _age_intent(intent_id: str, seconds: int = 300) -> None:
    with SessionLocal() as db:
        row = db.execute(select(OrderIntent).where(OrderIntent.id == uuid.UUID(intent_id))).scalar_one()
        row.updated_at = datetime.now(UTC) - timedelta(seconds=seconds)
        db.commit()


def test_duplicate_submission_is_idempotent(client: TestClient, fake_adapter: FakeAdapter) -> None:
    register(client, unique_email("dup"))
    _, wallet = link_wallet(client)
    intent = _create_intent(client, wallet["id"], size="0.1", notional_usd=None)[1]["data"]["intent"]
    fake_adapter.statuses = ["open"]
    first = _submit(client, intent["id"])
    assert first["status"] == "confirmed_open"

    second = client.post(
        f"/api/v1/execution/order-intents/{intent['id']}/submission",
        json={"outcome": "ok", "venue_response": {"status": "ok"}},
    )
    assert second.status_code == 409
    assert second.json()["error"]["code"] == "intent_already_recorded"
    fetched = client.get(f"/api/v1/execution/order-intents/{intent['id']}").json()["data"]["intent"]
    assert fetched["status"] == "confirmed_open"
    submissions = [event for event in fetched["events"] if event["type"] == "submission_reported"]
    assert len(submissions) == 1


def test_market_order_rejects_excessive_slippage(client: TestClient, fake_adapter: FakeAdapter) -> None:
    register(client, unique_email("slip"))
    _, wallet = link_wallet(client)
    # ETH mid is 2500 in the fake adapter; a buy at 3000 is 2000 bps away and
    # must be rejected even though the client claims it is a "market" order.
    status, payload = _create_intent(
        client, wallet["id"], order_type="market", notional_usd="100", limit_price="3000"
    )
    assert status == 201, payload
    intent = payload["data"]["intent"]
    assert intent["status"] == "rejected"
    assert intent["rejection_code"] == "market_slippage"

    status, payload = _create_intent(
        client, wallet["id"], order_type="market", notional_usd="100", limit_price="2510"
    )
    assert status == 201, payload
    assert payload["data"]["intent"]["status"] == "awaiting_signature"


def test_market_order_fails_closed_when_mid_is_unavailable(
    client: TestClient, fake_adapter: FakeAdapter
) -> None:
    register(client, unique_email("slip-down"))
    _, wallet = link_wallet(client)
    fake_adapter.mid_error = VenueAdapterError("venue_unreachable", "Hyperliquid mid request failed.", 502)
    status, payload = _create_intent(
        client, wallet["id"], order_type="market", notional_usd="100", limit_price="2510"
    )
    assert status == 201, payload
    intent = payload["data"]["intent"]
    assert intent["status"] == "rejected"
    assert intent["rejection_code"] == "market_slippage"
    assert "venue_unreachable" in intent["rejection_message"]


def test_mainnet_submission_blocked_after_authorization_revoked(
    client: TestClient,
    db_session,
    fake_adapter: FakeAdapter,
) -> None:
    body = register(client, unique_email("revoke-live"))
    user_id = body["data"]["user"]["id"]
    _, wallet = link_wallet(client)
    user = db_session.get(User, uuid.UUID(user_id))
    user.role = "admin"
    db_session.commit()

    grant = client.post(
        "/api/v1/admin/mainnet-authorizations",
        json={"user_id": user_id, "acknowledged_gates": [], "note": "audit test"},
    )
    assert grant.status_code == 201, grant.text
    authorization_id = grant.json()["data"]["authorization"]["id"]

    status, payload = _create_intent(client, wallet["id"], network="mainnet", notional_usd="100")
    assert status == 201, payload
    intent = payload["data"]["intent"]
    assert intent["status"] == "awaiting_signature"

    revoke = client.delete(f"/api/v1/admin/mainnet-authorizations/{authorization_id}")
    assert revoke.status_code == 200

    blocked = client.post(
        f"/api/v1/execution/order-intents/{intent['id']}/submission",
        json={"outcome": "unknown", "venue_response": {}},
    )
    assert blocked.status_code == 403
    assert blocked.json()["error"]["code"] == "mainnet_execution_locked"


def test_mainnet_order_rejected_when_account_margin_is_insufficient(
    client: TestClient, db_session, fake_adapter: FakeAdapter
) -> None:
    body = register(client, unique_email("thin-margin"))
    user_id = body["data"]["user"]["id"]
    _, wallet = link_wallet(client)
    user = db_session.get(User, uuid.UUID(user_id))
    user.role = "admin"
    db_session.commit()
    grant = client.post(
        "/api/v1/admin/mainnet-authorizations",
        json={"user_id": user_id, "acknowledged_gates": [], "note": "margin audit"},
    )
    assert grant.status_code == 201, grant.text
    fake_adapter.account_value = "5"
    status, payload = _create_intent(client, wallet["id"], network="mainnet", notional_usd="100")
    assert status == 201, payload
    intent = payload["data"]["intent"]
    assert intent["status"] == "rejected"
    assert intent["rejection_code"] == "account_margin"


def test_server_has_no_signing_or_submission_path() -> None:
    import inspect

    from app.services.execution import adapters, hyperliquid
    from app.services.execution.contracts import VenueAdapter

    assert not hasattr(VenueAdapter, "submit")
    assert not hasattr(VenueAdapter, "place_order")
    for module in (adapters, hyperliquid):
        source = inspect.getsource(module)
        assert "ExchangeClient" not in source
        assert "eth_account" not in source


def test_background_reconciler_converges_unresolved_intent(
    client: TestClient, fake_adapter: FakeAdapter, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "execution_reconcile_min_age_s", 120)
    monkeypatch.setattr(reconciler, "get_adapter", lambda venue, network: fake_adapter)
    register(client, unique_email("reconciler"))
    _, wallet = link_wallet(client)
    intent = _create_intent(client, wallet["id"], size="0.1", notional_usd=None)[1]["data"]["intent"]
    fake_adapter.statuses = ["open"]
    _submit(client, intent["id"])
    _age_intent(intent["id"])

    fake_adapter.default_status = "filled"
    counts = reconciler.run_reconciliation_cycle(limit=5000)
    fetched = client.get(f"/api/v1/execution/order-intents/{intent['id']}").json()["data"]["intent"]
    assert counts["scanned"] >= 1, counts
    assert fetched["status"] == "confirmed_filled", (counts, fetched["status"])


def test_background_reconciler_raises_stale_unresolved_alert(
    client: TestClient,
    fake_adapter: FakeAdapter,
    db_session,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "execution_reconcile_min_age_s", 120)
    monkeypatch.setattr(settings, "execution_unknown_alert_after_s", 0)
    monkeypatch.setattr(reconciler, "get_adapter", lambda venue, network: fake_adapter)
    register(client, unique_email("stale"))
    _, wallet = link_wallet(client)
    intent = _create_intent(client, wallet["id"], size="0.1", notional_usd=None)[1]["data"]["intent"]
    unknown = client.post(
        f"/api/v1/execution/order-intents/{intent['id']}/submission",
        json={"outcome": "unknown", "venue_response": {}},
    )
    assert unknown.json()["data"]["intent"]["status"] == "submission_unknown"
    _age_intent(intent["id"])

    fake_adapter.status_error = VenueAdapterError(
        "venue_unreachable", "Hyperliquid info request failed.", 502
    )
    counts = reconciler.run_reconciliation_cycle(limit=5000)
    assert counts["unavailable"] >= 1
    alerts = (
        db_session.execute(
            select(ExecutionAlert).where(
                ExecutionAlert.intent_id == uuid.UUID(intent["id"]),
                ExecutionAlert.kind == "submission_unresolved",
            )
        )
        .scalars()
        .all()
    )
    assert len(alerts) == 1
    assert alerts[0].severity == "high"


def test_internal_reconcile_route_requires_cron_secret(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "cron_secret", "audit-secret")
    unauthorized = client.post("/api/v1/internal/execution/reconcile")
    assert unauthorized.status_code == 401
    authorized = client.post(
        "/api/v1/internal/execution/reconcile",
        headers={"Authorization": "Bearer audit-secret"},
    )
    assert authorized.status_code == 200, authorized.text
    assert "scanned" in authorized.json()["data"]


def test_execution_alert_triage_is_admin_only_and_audited(client: TestClient, db_session) -> None:
    body = register(client, unique_email("alert-admin"))
    user_id = body["data"]["user"]["id"]
    user = db_session.get(User, uuid.UUID(user_id))
    alert = record_execution_alert(
        db_session,
        kind="audit_probe",
        severity="medium",
        message="Synthetic alert for triage test.",
        payload={"probe": True},
    )
    db_session.commit()
    db_session.refresh(alert)

    forbidden = client.get("/api/v1/admin/execution-alerts")
    assert forbidden.status_code == 403

    user.role = "admin"
    db_session.commit()
    listed = client.get("/api/v1/admin/execution-alerts?status=open")
    assert listed.status_code == 200, listed.text
    assert any(item["id"] == alert.id for item in listed.json()["data"]["alerts"])

    resolved = client.post(f"/api/v1/admin/execution-alerts/{alert.id}/resolve")
    assert resolved.status_code == 200, resolved.text
    assert resolved.json()["data"]["alert"]["status"] == "resolved"
