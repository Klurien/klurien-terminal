from __future__ import annotations

import json
import uuid
from datetime import UTC, datetime, timedelta
from decimal import Decimal

import pytest
from eth_account import Account
from eth_account.messages import encode_defunct
from fastapi import HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.config import settings
from app.db import SessionLocal
from app.models import OrderIntent, User, WalletLink, WalletLinkChallenge
from app.services.execution.contracts import (
    PerpAsset,
    VenueAdapterError,
    VenueAssetMetadata,
    VenueMark,
    VenueMid,
    VenueOrderStatus,
)
from app.services.execution.guard import assert_execution_allowed
from app.services.execution.hyperliquid import resolve_mid, resolve_perp_asset
from app.services.execution.risk import decimal_places, significant_figures
from tests.conftest import CsrfTestClient
from tests.test_identity import register, unique_email


class FakeAdapter:
    venue = "hyperliquid"
    network = "testnet"
    base_url = "https://api.hyperliquid-testnet.xyz"

    def __init__(self) -> None:
        self.statuses: list[str] = []
        self.default_status = "open"
        self.status_error: VenueAdapterError | None = None
        self.calls: list[str] = []
        self.cloid_override: str | None = None
        self.omit_cloid = False
        self.mid_price = "44989.5"
        self.mid_error: VenueAdapterError | None = None
        self.mark_price = "2500"
        self.mark_error: VenueAdapterError | None = None
        self.account_value = "100000"
        self.account_margin_used = "0"
        self.account_positions: list[dict] = []
        self.account_state_error: VenueAdapterError | None = None
        self.funding_entries: list[dict] = [
            {"time": 1_767_000_000_000, "delta": {"coin": "ETH", "usdc": "1.25"}},
            {"time": 1_767_003_600_000, "delta": {"coin": "ETH", "usdc": "-0.5"}},
        ]
        self.funding_error: VenueAdapterError | None = None
        self.portfolio_error: VenueAdapterError | None = None

    def account_state(self, wallet_address: str) -> dict:
        self.calls.append(f"account_state:{wallet_address}")
        if self.account_state_error is not None:
            raise self.account_state_error
        return {
            "network": self.network,
            "address": wallet_address,
            "state": {
                "crossMarginSummary": {
                    "accountValue": self.account_value,
                    "totalMarginUsed": self.account_margin_used,
                },
                "assetPositions": [
                    {"type": "oneWay", "position": position} for position in self.account_positions
                ],
            },
        }

    def spot_state(self, wallet_address: str) -> dict:
        return {"network": self.network, "address": wallet_address, "state": {"balances": []}}

    def open_orders(self, wallet_address: str) -> dict:
        return {
            "network": self.network,
            "address": wallet_address,
            "orders": [
                {
                    "coin": "ETH",
                    "oid": 7,
                    "side": "B",
                    "sz": "0.1",
                    "limitPx": "2500",
                    "timestamp": 1_767_000_000_000,
                }
            ],
        }

    def user_fills(self, wallet_address: str) -> dict:
        return {
            "network": self.network,
            "address": wallet_address,
            "fills": [
                {
                    "coin": "ETH",
                    "oid": 8,
                    "side": "S",
                    "sz": "0.1",
                    "px": "2550",
                    "closedPnl": "5",
                    "fee": "0.1",
                    "time": 1_767_003_600_000,
                    "dir": "Close Long",
                }
            ],
        }

    def user_funding(self, wallet_address: str) -> dict:
        if self.funding_error is not None:
            raise self.funding_error
        return {
            "network": self.network,
            "address": wallet_address,
            "entries": self.funding_entries,
        }

    def portfolio(self, wallet_address: str) -> dict:
        if self.portfolio_error is not None:
            raise self.portfolio_error
        return {
            "network": self.network,
            "address": wallet_address,
            "portfolio": [
                [
                    "day",
                    {
                        "accountValueHistory": [[1_767_000_000_000, "100"], [1_767_003_600_000, "105"]],
                        "pnlHistory": [[1_767_000_000_000, "0"], [1_767_003_600_000, "5"]],
                    },
                ]
            ],
        }

    def mid(self, symbol: str) -> VenueMid:
        self.calls.append(f"mid:{symbol}")
        if self.mid_error is not None:
            raise self.mid_error
        if "BTC" in symbol.upper():
            return VenueMid(
                asset="BTC",
                mid=self.mid_price,
                retrieved_at=datetime(2026, 12, 18, 12, 0, tzinfo=UTC),
            )
        if "ETH" in symbol.upper():
            return VenueMid(
                asset="ETH",
                mid="2500",
                retrieved_at=datetime(2026, 12, 18, 12, 0, tzinfo=UTC),
            )
        raise VenueAdapterError(
            "asset_not_listed",
            f"Hyperliquid testnet reported no mid for '{symbol}'.",
            422,
        )

    def mark(self, symbol: str) -> VenueMark:
        self.calls.append(f"mark:{symbol}")
        if self.mark_error is not None:
            raise self.mark_error
        upper = symbol.upper()
        if "ETH" in upper:
            return VenueMark(
                asset="ETH",
                mark=self.mark_price,
                retrieved_at=datetime(2026, 12, 18, 12, 0, tzinfo=UTC),
            )
        if "BTC" in upper:
            return VenueMark(
                asset="BTC",
                mark="45000",
                retrieved_at=datetime(2026, 12, 18, 12, 0, tzinfo=UTC),
            )
        raise VenueAdapterError(
            "asset_not_listed",
            f"Hyperliquid testnet reported no mark for '{symbol}'.",
            422,
        )

    def perp_asset(self, symbol: str) -> VenueAssetMetadata:
        self.calls.append(f"perp_asset:{symbol}")
        upper = symbol.upper()
        if "ETH" in upper:
            asset = PerpAsset(name="ETH", index=4, sz_decimals=4, max_leverage=25, margin_table_id=53)
        elif "BTC" in upper:
            asset = PerpAsset(name="BTC", index=3, sz_decimals=5, max_leverage=40, margin_table_id=1)
        else:
            raise VenueAdapterError(
                "asset_not_listed",
                f"Hyperliquid testnet does not list '{symbol}' as a perpetual market.",
                422,
            )
        return VenueAssetMetadata(
            asset=asset,
            raw_entry={
                "name": asset.name,
                "szDecimals": asset.sz_decimals,
                "maxLeverage": asset.max_leverage,
            },
            retrieved_at=datetime(2026, 12, 18, 12, 0, tzinfo=UTC),
            endpoint=self.base_url,
            universe_size=213,
        )

    def order_status(self, wallet_address: str, cloid: str, oid: int | None = None) -> VenueOrderStatus:
        self.calls.append(f"order_status:{cloid}")
        if self.status_error is not None:
            raise self.status_error
        status = self.statuses.pop(0) if self.statuses else self.default_status
        resolved_oid = oid if oid is not None else 777
        raw = {
            "status": "order" if status != "unknownOid" else "unknownOid",
            "order": {
                "order": {"oid": resolved_oid, "cloid": cloid},
                "status": status,
            },
        }
        return VenueOrderStatus(
            status=status,
            oid=resolved_oid if status != "unknownOid" else None,
            raw=raw,
            retrieved_at=datetime.now(UTC),
            cloid=(
                None
                if status == "unknownOid" or self.omit_cloid
                else (self.cloid_override if self.cloid_override is not None else cloid)
            ),
        )


@pytest.fixture()
def fake_adapter(monkeypatch: pytest.MonkeyPatch) -> FakeAdapter:
    adapter = FakeAdapter()
    monkeypatch.setattr("app.api.routes.execution.resolve_adapter", lambda venue, network: adapter)
    return adapter


def _sign_message(account: Account, message: str) -> str:
    signed = Account.sign_message(encode_defunct(text=message), private_key=account.key)
    return "0x" + bytes(signed.signature).hex()


def link_wallet(
    client: TestClient, *, label: str = "Test wallet", chain_id: int = 421614
) -> tuple[Account, dict]:
    account = Account.create()
    challenge_response = client.post(
        "/api/v1/wallets/challenges",
        json={"address": account.address, "chain_id": chain_id},
    )
    assert challenge_response.status_code == 201, challenge_response.text
    challenge = challenge_response.json()["data"]["challenge"]
    signature = _sign_message(account, challenge["message"])
    response = client.post(
        "/api/v1/wallets",
        json={
            "challenge_id": challenge["challenge_id"],
            "address": account.address,
            "signature": signature,
            "label": label,
        },
    )
    assert response.status_code == 201, response.text
    return account, response.json()["data"]["wallet"]


def _intent_payload(wallet_id: str, **overrides: object) -> dict:
    payload: dict[str, object] = {
        "venue": "hyperliquid",
        "network": "testnet",
        "wallet_link_id": wallet_id,
        "symbol": "ETH-USD",
        "side": "buy",
        "order_type": "limit",
        "time_in_force": "Gtc",
        "notional_usd": "1000",
        "limit_price": "2500",
        "leverage": 2,
        "reduce_only": False,
    }
    payload.update(overrides)
    return payload


def _create_intent(client: TestClient, wallet_id: str, **overrides: object) -> tuple[int, dict]:
    response = client.post("/api/v1/execution/order-intents", json=_intent_payload(wallet_id, **overrides))
    return response.status_code, response.json()


def test_execution_capabilities_report_testnet_enabled_and_mainnet_gated(
    client: TestClient,
) -> None:
    response = client.get("/api/v1/execution/capabilities")
    assert response.status_code == 200, response.text
    data = response.json()["data"]
    assert data["custody"] == "non_custodial"
    assert data["stores_private_keys"] is False
    assert data["server_can_sign"] is False
    networks = {item["id"]: item for item in data["networks"]}
    assert networks["testnet"]["enabled"] is True
    assert networks["mainnet"]["enabled"] is False
    assert networks["mainnet"]["authorization_required"] is True
    assert networks["mainnet"]["venues"] == ["hyperliquid"]
    assert len(networks["mainnet"]["gates"]) >= 4
    assert all(gate["status"] == "pending" for gate in networks["mainnet"]["gates"])
    assert data["guard"]["mainnet_authorization_model"] == "explicit_per_user_owner_authorization"
    assert data["guard"]["config_can_unlock_mainnet"] is False
    venue = data["venues"][0]
    assert venue["id"] == "hyperliquid"
    assert venue["networks"]["testnet"]["enabled"] is True
    assert venue["networks"]["testnet"]["signing_mode"] == "direct_wallet_l1_action"
    assert venue["networks"]["mainnet"]["enabled"] is False
    assert venue["networks"]["mainnet"]["wired"] is True
    assert any("never asks for seed phrases" in item for item in data["disclosures"])


def test_testnet_mid_reference_endpoint_reports_provenance(
    client: TestClient, fake_adapter: FakeAdapter
) -> None:
    response = client.get("/api/v1/execution/venues/hyperliquid/testnet/mid", params={"symbol": "BTC-USD"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["data"] == {
        "venue": "hyperliquid",
        "network": "testnet",
        "symbol": "BTC-USD",
        "asset": "BTC",
        "mid": "44989.5",
        "source": 'Hyperliquid testnet POST /info {type: "allMids"}',
        "retrieved_at": "2026-12-18T12:00:00Z",
        "funds": "mock",
    }
    assert body["meta"]["reference_only"] is True
    assert body["meta"]["server_can_sign"] is False
    assert fake_adapter.calls[-1] == "mid:BTC-USD"

    missing = client.get("/api/v1/execution/venues/hyperliquid/testnet/mid", params={"symbol": "NOPE-USD"})
    assert missing.status_code == 422
    assert missing.json()["error"]["code"] == "asset_not_listed"

    fake_adapter.mid_error = VenueAdapterError(
        "venue_unreachable", "Hyperliquid testnet info request failed (TimeoutException).", 502
    )
    unreachable = client.get("/api/v1/execution/venues/hyperliquid/testnet/mid", params={"symbol": "BTC-USD"})
    assert unreachable.status_code == 502
    assert unreachable.json()["error"]["code"] == "venue_unreachable"


def test_resolve_mid_prefers_exact_names_and_rejects_bad_values() -> None:
    mids = {"BTC": "44989.5", "kPEPE": "0.012345", "ETH": "2500.25", "BAD": "not-a-number", "ZERO": "0"}
    assert resolve_mid("BTC-USD", mids) == ("BTC", "44989.5")
    assert resolve_mid("kPEPE", mids) == ("kPEPE", "0.012345")
    assert resolve_mid("KPEPE-USD", mids) == ("kPEPE", "0.012345")
    assert resolve_mid("ETH", mids) == ("ETH", "2500.25")
    for symbol in ("BAD-USD", "ZERO-USD", "MISSING-USD", ""):
        with pytest.raises(VenueAdapterError) as exc:
            resolve_mid(symbol, mids)
        assert exc.value.status_code == 422
        assert exc.value.code == "asset_not_listed"


def test_testnet_mid_respects_execution_kill_switch(
    client: TestClient, fake_adapter: FakeAdapter, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "execution_testnet_enabled", False)
    response = client.get("/api/v1/execution/venues/hyperliquid/testnet/mid", params={"symbol": "BTC-USD"})
    assert response.status_code == 403
    assert response.json()["error"]["code"] == "testnet_execution_disabled"
    assert not any(call.startswith("mid:") for call in fake_adapter.calls)


def test_mainnet_guard_cannot_be_unlocked_by_config(monkeypatch: pytest.MonkeyPatch) -> None:
    for flag in (True, False):
        monkeypatch.setattr(settings, "execution_testnet_enabled", flag)
        monkeypatch.setattr(settings, "execution_mainnet_enabled", True)
        with pytest.raises(HTTPException) as exc:
            assert_execution_allowed("hyperliquid", "mainnet")
        assert exc.value.status_code == 403
        assert exc.value.detail["error"]["code"] == "mainnet_execution_locked"

    monkeypatch.setattr(settings, "execution_testnet_enabled", False)
    with pytest.raises(HTTPException) as testnet_exc:
        assert_execution_allowed("hyperliquid", "testnet")
    assert testnet_exc.value.status_code == 403
    assert testnet_exc.value.detail["error"]["code"] == "testnet_execution_disabled"

    with pytest.raises(HTTPException) as venue_exc:
        assert_execution_allowed("unknown-venue", "testnet")
    assert venue_exc.value.status_code == 422
    assert venue_exc.value.detail["error"]["code"] == "unsupported_venue"


def test_mainnet_authorization_gate_and_kill_switch(
    client: TestClient,
    db_session,
    fake_adapter: FakeAdapter,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    email = unique_email("mainnet-owner")
    body = register(client, email)
    user_id = body["data"]["user"]["id"]
    _, wallet = link_wallet(client)
    user = db_session.get(User, uuid.UUID(user_id))
    assert user is not None
    user.role = "admin"
    db_session.commit()

    # No authorization: blocked before adapter resolution.
    status, payload = _create_intent(client, wallet["id"], network="mainnet", notional_usd="100")
    assert status == 403
    assert payload["error"]["code"] == "mainnet_execution_locked"

    grant = client.post(
        "/api/v1/admin/mainnet-authorizations",
        json={
            "user_id": user_id,
            "acknowledged_gates": ["legal_regulatory_review", "independent_security_audit"],
            "note": "Owner-operated pilot with explicit risk acceptance.",
        },
    )
    assert grant.status_code == 201, grant.text
    authorization_id = grant.json()["data"]["authorization"]["id"]

    status, payload = _create_intent(client, wallet["id"], network="mainnet", notional_usd="100")
    assert status == 201, payload
    intent = payload["data"]["intent"]
    assert intent["status"] == "awaiting_signature"
    assert intent["network"] == "mainnet"
    assert intent["action_preview"]["signing"]["is_testnet"] is False
    assert any(check["code"] == "account_margin" for check in intent["risk_checks"])

    # A configuration flag can only disable an authorized deployment.
    monkeypatch.setattr(settings, "execution_mainnet_enabled", False)
    status, payload = _create_intent(client, wallet["id"], network="mainnet", notional_usd="100")
    assert status == 403
    assert payload["error"]["code"] == "mainnet_execution_disabled"
    monkeypatch.setattr(settings, "execution_mainnet_enabled", True)

    revoke = client.delete(f"/api/v1/admin/mainnet-authorizations/{authorization_id}")
    assert revoke.status_code == 200, revoke.text
    status, payload = _create_intent(client, wallet["id"], network="mainnet", notional_usd="100")
    assert status == 403
    assert payload["error"]["code"] == "mainnet_execution_locked"


def test_mainnet_intent_is_blocked_before_adapter_resolution(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    email = unique_email("mainnet")
    register(client, email)
    _, wallet = link_wallet(client)

    def forbidden_adapter(venue: str, network: str) -> FakeAdapter:
        raise AssertionError("mainnet must not reach adapter resolution")

    monkeypatch.setattr("app.api.routes.execution.resolve_adapter", forbidden_adapter)
    status, body = _create_intent(client, wallet["id"], network="mainnet")
    assert status == 403
    assert body["error"]["code"] == "mainnet_execution_locked"


def test_market_order_forces_ioc_and_venue_cancel_reconciles(
    client: TestClient, fake_adapter: FakeAdapter
) -> None:
    register(client, unique_email("market"))
    _, wallet = link_wallet(client)
    status, payload = _create_intent(client, wallet["id"], order_type="market", time_in_force="Gtc")
    assert status == 201, payload
    intent = payload["data"]["intent"]
    assert intent["status"] == "awaiting_signature"
    assert intent["time_in_force"] == "Ioc"
    assert intent["action_preview"]["request"]["t"] == {"limit": {"tif": "Ioc"}}
    assert any("Market order" in note for note in intent["action_preview"]["notes"])

    fake_adapter.statuses = ["open"]
    submission = client.post(
        f"/api/v1/execution/order-intents/{intent['id']}/submission",
        json={
            "outcome": "ok",
            "venue_response": {
                "status": "ok",
                "response": {"data": {"statuses": [{"resting": {"oid": 777}}]}},
            },
        },
    )
    assert submission.status_code == 200, submission.text
    updated = submission.json()["data"]["intent"]
    assert updated["status"] == "confirmed_open"
    assert updated["venue_oid"] == 777

    fake_adapter.statuses = ["canceled"]
    cancelled = client.post(
        f"/api/v1/execution/order-intents/{intent['id']}/venue-cancel",
        json={"outcome": "ok", "venue_response": {"status": "ok"}},
    )
    assert cancelled.status_code == 200, cancelled.text
    result = cancelled.json()["data"]["intent"]
    assert result["cancel"]["status"] == "confirmed_cancelled"
    assert result["status"] == "confirmed_closed"


def test_reconcile_cannot_downgrade_terminal_state_from_a_stale_session(
    client: TestClient, fake_adapter: FakeAdapter
) -> None:
    from app.services.execution.intents import reconcile_intent

    body = register(client, unique_email("race"))
    user_id = body["data"]["user"]["id"]
    _, wallet = link_wallet(client)
    intent = _create_intent(client, wallet["id"], size="0.1", notional_usd=None)[1]["data"]["intent"]

    fake_adapter.statuses = ["open"]
    submitted = client.post(
        f"/api/v1/execution/order-intents/{intent['id']}/submission",
        json={
            "outcome": "ok",
            "venue_response": {
                "status": "ok",
                "response": {"data": {"statuses": [{"resting": {"oid": 777}}]}},
            },
        },
    )
    assert submitted.status_code == 200, submitted.text
    assert submitted.json()["data"]["intent"]["status"] == "confirmed_open"

    with SessionLocal() as stale_db:
        stale_user = stale_db.get(User, uuid.UUID(user_id))
        stale_intent = stale_db.execute(
            select(OrderIntent).where(OrderIntent.id == uuid.UUID(intent["id"]))
        ).scalar_one()
        assert stale_intent.status == "confirmed_open"

        # A concurrent session confirms the fill first.
        fake_adapter.statuses = ["filled"]
        confirmed = client.post(f"/api/v1/execution/order-intents/{intent['id']}/reconcile")
        assert confirmed.status_code == 200, confirmed.text
        assert confirmed.json()["data"]["intent"]["status"] == "confirmed_filled"

        # The stale session now sees an older "open" response. It must not
        # downgrade the confirmed fill or overwrite its evidence.
        fake_adapter.statuses = ["open"]
        result = reconcile_intent(
            stale_db, stale_user, intent["id"], adapter=fake_adapter, _intent=stale_intent
        )
        assert result.status == "confirmed_filled"
        assert result.reconciliation["venue_status"] == "filled"


def test_per_user_intent_velocity_limit(
    client: TestClient, fake_adapter: FakeAdapter, monkeypatch: pytest.MonkeyPatch
) -> None:
    register(client, unique_email("velocity"))
    _, wallet = link_wallet(client)
    monkeypatch.setattr(settings, "execution_max_intents_per_minute", 2)
    for _ in range(2):
        status, payload = _create_intent(client, wallet["id"], notional_usd="100")
        assert status == 201, payload
    limited = client.post(
        "/api/v1/execution/order-intents", json=_intent_payload(wallet["id"], notional_usd="100")
    )
    assert limited.status_code == 429
    assert limited.json()["error"]["code"] == "intent_rate_limited"


def test_venue_cancel_racing_a_fill_is_not_reported_as_cancelled(
    client: TestClient, fake_adapter: FakeAdapter
) -> None:
    register(client, unique_email("cancel-race"))
    _, wallet = link_wallet(client)
    intent = _create_intent(client, wallet["id"], size="0.1", notional_usd=None)[1]["data"]["intent"]

    fake_adapter.statuses = ["open"]
    submitted = client.post(
        f"/api/v1/execution/order-intents/{intent['id']}/submission",
        json={
            "outcome": "ok",
            "venue_response": {
                "status": "ok",
                "response": {"data": {"statuses": [{"resting": {"oid": 777}}]}},
            },
        },
    )
    assert submitted.json()["data"]["intent"]["status"] == "confirmed_open"

    # The cancel is accepted by the wallet/venue, but the order filled first.
    fake_adapter.statuses = ["filled"]
    cancelled = client.post(
        f"/api/v1/execution/order-intents/{intent['id']}/venue-cancel",
        json={"outcome": "ok", "venue_response": {"status": "ok"}},
    )
    assert cancelled.status_code == 200, cancelled.text
    result = cancelled.json()["data"]["intent"]
    assert result["status"] == "confirmed_filled"
    assert result["cancel"]["status"] == "filled_before_cancel"


def test_account_read_includes_funding_and_degrades_when_funding_fails(
    client: TestClient, fake_adapter: FakeAdapter
) -> None:
    register(client, unique_email("account-read"))
    _account, wallet = link_wallet(client)
    response = client.get(
        "/api/v1/execution/account",
        params={"wallet_link_id": wallet["id"], "network": "testnet"},
    )
    assert response.status_code == 200, response.text
    data = response.json()["data"]
    assert data["fills"]["fills"][0]["closedPnl"] == "5"
    assert data["funding"]["entries"] == fake_adapter.funding_entries
    assert data["funding"].get("unavailable") is not True
    assert data["performance"]["portfolio"][0][0] == "day"
    assert data["performance"].get("unavailable") is not True

    fake_adapter.funding_error = VenueAdapterError("venue_unreachable", "down", 502)
    fake_adapter.portfolio_error = VenueAdapterError("venue_unreachable", "down", 502)
    degraded = client.get(
        "/api/v1/execution/account",
        params={"wallet_link_id": wallet["id"], "network": "testnet"},
    )
    assert degraded.status_code == 200, degraded.text
    funding = degraded.json()["data"]["funding"]
    assert funding["entries"] == []
    assert funding["unavailable"] is True
    performance = degraded.json()["data"]["performance"]
    assert performance["portfolio"] == []
    assert performance["unavailable"] is True
    # Positions, orders and fills still come through when funding is down.
    assert degraded.json()["data"]["open_orders"]["orders"][0]["oid"] == 7


def test_hyperliquid_user_funding_normalizes_payload(monkeypatch: pytest.MonkeyPatch) -> None:
    from app.services.execution.hyperliquid import HyperliquidAdapter

    adapter = HyperliquidAdapter("testnet")
    seen: dict[str, object] = {}

    def fake_request(body: dict[str, object]) -> object:
        seen.update(body)
        return [{"time": 1, "delta": {"coin": "ETH", "usdc": "-0.5"}}]

    monkeypatch.setattr(adapter, "_request_info", fake_request)
    result = adapter.user_funding("0xabc")
    assert seen == {"type": "userFunding", "user": "0xabc"}
    assert result["entries"][0]["delta"]["usdc"] == "-0.5"
    assert result["source"] == 'POST /info {type: "userFunding"}'


def test_hyperliquid_portfolio_normalizes_payload(monkeypatch: pytest.MonkeyPatch) -> None:
    from app.services.execution.hyperliquid import HyperliquidAdapter

    adapter = HyperliquidAdapter("testnet")
    seen: dict[str, object] = {}

    def fake_request(body: dict[str, object]) -> object:
        seen.update(body)
        return [["day", {"accountValueHistory": [[1, "10"], [2, "11"]], "pnlHistory": []}]]

    monkeypatch.setattr(adapter, "_request_info", fake_request)
    result = adapter.portfolio("0xabc")
    assert seen == {"type": "portfolio", "user": "0xabc"}
    assert result["portfolio"][0][0] == "day"
    assert result["source"] == 'POST /info {type: "portfolio"}'


def test_adapter_is_wired_for_both_networks() -> None:
    from app.services.execution.adapters import get_adapter

    assert get_adapter("hyperliquid", "testnet").network == "testnet"
    mainnet = get_adapter("hyperliquid", "mainnet")
    assert mainnet.network == "mainnet"
    assert mainnet.base_url == settings.execution_hyperliquid_mainnet_url.rstrip("/")


def test_wallet_link_requires_session_and_proves_address_ownership(client: TestClient) -> None:
    account = Account.create()
    challenge_payload = {"address": account.address, "chain_id": 421614}

    assert client.post("/api/v1/wallets/challenges", json=challenge_payload).status_code == 401

    email = unique_email("wallet")
    register(client, email)
    key_response = client.post("/api/v1/api-keys", json={"name": "write key", "scopes": ["write"]})
    assert key_response.status_code == 201
    secret = key_response.json()["data"]["secret"]

    # A write-scoped API key is still not an interactive wallet-owning session.
    client.cookies.clear()
    via_key = client.post(
        "/api/v1/wallets/challenges",
        json=challenge_payload,
        headers={"Authorization": f"Bearer {secret}"},
    )
    assert via_key.status_code == 403
    assert via_key.json()["error"]["code"] == "session_required"

    assert (
        client.post(
            "/api/v1/auth/login", json={"email": email, "password": "correct-horse-battery"}
        ).status_code
        == 200
    )

    challenge_response = client.post("/api/v1/wallets/challenges", json=challenge_payload)
    assert challenge_response.status_code == 201, challenge_response.text
    challenge = challenge_response.json()["data"]["challenge"]
    assert challenge["address"] == account.address.lower()
    assert challenge["message"].startswith("testserver wants you to sign in")
    assert "does not authorize any transaction" in challenge["message"]
    assert "EOA ECDSA" in challenge["signing"]["verification"]

    wrong_account = Account.create()
    wrong_sig = _sign_message(wrong_account, challenge["message"])
    rejected = client.post(
        "/api/v1/wallets",
        json={
            "challenge_id": challenge["challenge_id"],
            "address": account.address,
            "signature": wrong_sig,
        },
    )
    assert rejected.status_code == 422
    assert rejected.json()["error"]["code"] == "signature_mismatch"

    signature = _sign_message(account, challenge["message"])
    linked_response = client.post(
        "/api/v1/wallets",
        json={
            "challenge_id": challenge["challenge_id"],
            "address": account.address,
            "signature": signature,
            "label": "Primary",
        },
    )
    assert linked_response.status_code == 201, linked_response.text
    linked = linked_response.json()["data"]["wallet"]
    assert linked["address"] == account.address.lower()
    assert linked["label"] == "Primary"
    assert linked["revoked_at"] is None
    assert linked["verification"]["private_key_stored"] is False
    assert linked["verification"]["signature_stored"] is False
    assert linked["verification"]["method"].startswith("EIP-191")

    replay = client.post(
        "/api/v1/wallets",
        json={
            "challenge_id": challenge["challenge_id"],
            "address": account.address,
            "signature": signature,
        },
    )
    assert replay.status_code == 409
    assert replay.json()["error"]["code"] == "challenge_used"

    with SessionLocal() as db:
        stored = db.execute(
            select(WalletLink).where(WalletLink.address == account.address.lower())
        ).scalar_one()
        assert stored.metadata_["verification"] == "eip191_personal_sign"
        assert len(stored.metadata_["message_hash"]) == 64
        # No signature or private key material is persisted on the link.
        assert "signature" not in stored.metadata_
        assert "private_key" not in stored.metadata_

    listing = client.get("/api/v1/wallets")
    assert listing.status_code == 200
    assert len(listing.json()["data"]["wallets"]) == 1

    revoked = client.delete(f"/api/v1/wallets/{linked['id']}")
    assert revoked.status_code == 200
    assert revoked.json()["data"]["wallet"]["revoked_at"] is not None
    assert client.get("/api/v1/wallets").json()["data"]["wallets"] == []


def test_wallet_challenge_expiry_and_unique_active_address(client: TestClient) -> None:
    email = unique_email("conflict")
    register(client, email)
    account, _ = link_wallet(client)

    # A second user cannot link an address already actively linked elsewhere,
    # even with a valid proof signature.
    with CsrfTestClient(client.app) as second:
        register(second, unique_email("second"))
        challenge = second.post(
            "/api/v1/wallets/challenges",
            json={"address": account.address, "chain_id": 1},
        ).json()["data"]["challenge"]
        conflict = second.post(
            "/api/v1/wallets",
            json={
                "challenge_id": challenge["challenge_id"],
                "address": account.address,
                "signature": _sign_message(account, challenge["message"]),
            },
        )
        assert conflict.status_code == 409
        assert conflict.json()["error"]["code"] == "wallet_already_linked"

        expired_challenge = second.post(
            "/api/v1/wallets/challenges",
            json={"address": Account.create().address, "chain_id": 1},
        ).json()["data"]["challenge"]
        with SessionLocal() as db:
            row = db.execute(
                select(WalletLinkChallenge).where(WalletLinkChallenge.id == expired_challenge["challenge_id"])
            ).scalar_one()
            row.expires_at = datetime.now(UTC) - timedelta(seconds=1)
            db.commit()
        expired = second.post(
            "/api/v1/wallets",
            json={
                "challenge_id": expired_challenge["challenge_id"],
                "address": expired_challenge["address"],
                "signature": _sign_message(Account.create(), expired_challenge["message"]),
            },
        )
        assert expired.status_code == 409
        assert expired.json()["error"]["code"] == "challenge_expired"


def test_order_intent_auth_and_validation(client: TestClient, fake_adapter: FakeAdapter) -> None:
    email = unique_email("intents")
    register(client, email)
    account, wallet = link_wallet(client)

    # API keys cannot create order intents.
    key_response = client.post("/api/v1/api-keys", json={"name": "writer", "scopes": ["write"]})
    secret = key_response.json()["data"]["secret"]
    client.cookies.clear()
    via_key = client.post(
        "/api/v1/execution/order-intents",
        json=_intent_payload(wallet["id"]),
        headers={"Authorization": f"Bearer {secret}"},
    )
    assert via_key.status_code == 403
    assert via_key.json()["error"]["code"] == "session_required"
    assert (
        client.post(
            "/api/v1/auth/login", json={"email": email, "password": "correct-horse-battery"}
        ).status_code
        == 200
    )

    # Unknown venue / malformed payloads are rejected before risk evaluation.
    invalid_cloid = client.post(
        "/api/v1/execution/order-intents",
        json=_intent_payload(wallet["id"], client_order_id="not-a-cloid"),
    )
    assert invalid_cloid.status_code == 422
    assert invalid_cloid.json()["error"]["code"] == "invalid_client_order_id"

    both_inputs = client.post(
        "/api/v1/execution/order-intents",
        json=_intent_payload(wallet["id"], size="0.1", notional_usd="100"),
    )
    assert both_inputs.status_code == 422

    # Another user cannot reference this wallet link.
    with CsrfTestClient(client.app) as other:
        register(other, unique_email("other"))
        other.post(
            "/api/v1/auth/login", json={"email": other_email(other), "password": "correct-horse-battery"}
        )
        foreign = other.post("/api/v1/execution/order-intents", json=_intent_payload(wallet["id"]))
        assert foreign.status_code == 404
        assert foreign.json()["error"]["code"] == "wallet_not_found"

    status, body = _create_intent(client, wallet["id"], symbol="DOGE-USD")
    assert status == 201
    intent = body["data"]["intent"]
    assert intent["status"] == "rejected"
    assert intent["risk_passed"] is False
    assert intent["rejection_code"] == "asset_listed"
    assert "does not list" in intent["rejection_message"]
    assert intent["venue_metadata"]["error_code"] == "asset_not_listed"
    assert intent["action_preview"]["available"] is False

    status, body = _create_intent(client, wallet["id"], size="0.1", notional_usd=None, limit_price="1234.56")
    assert status == 201
    intent = body["data"]["intent"]
    assert intent["status"] == "rejected"
    assert intent["rejection_code"] == "price_precision"
    checks = {item["code"]: item for item in intent["risk_checks"]}
    assert checks["price_precision"]["passed"] is False
    assert "non-integer perp prices allow at most 5" in checks["price_precision"]["detail"]

    status, body = _create_intent(client, wallet["id"], size="0.1", notional_usd=None, limit_price="2500.123")
    assert status == 201
    assert body["data"]["intent"]["rejection_code"] == "price_precision"
    checks = {item["code"]: item for item in body["data"]["intent"]["risk_checks"]}
    assert "decimal place" in checks["price_precision"]["detail"]

    status, body = _create_intent(client, wallet["id"], notional_usd="5")
    assert status == 201
    intent = body["data"]["intent"]
    assert intent["status"] == "rejected"
    assert intent["rejection_code"] == "min_notional"
    assert intent["size"] == "0.002"

    status, body = _create_intent(client, wallet["id"], notional_usd="20000")
    assert status == 201
    assert body["data"]["intent"]["rejection_code"] == "notional_cap"

    status, body = _create_intent(client, wallet["id"], leverage=30)
    assert status == 201
    intent = body["data"]["intent"]
    assert intent["status"] == "rejected"
    codes = {item["code"]: item for item in intent["risk_checks"]}
    assert codes["leverage_within_venue"]["passed"] is False
    assert intent["rejection_code"] == "leverage_within_venue"

    # A valid notional-based intent computes exact size and signing request.
    status, body = _create_intent(client, wallet["id"])
    assert status == 201, body
    intent = body["data"]["intent"]
    assert intent["status"] == "awaiting_signature"
    assert intent["risk_passed"] is True
    assert intent["size"] == "0.4"
    assert intent["limit_price"] == "2500"
    assert intent["notional_usd"] == "1000"
    assert intent["wallet"]["address"] == account.address.lower()
    request = intent["action_preview"]["request"]
    assert request["a"] == 4
    assert request["b"] is True
    assert request["p"] == "2500"
    assert request["s"] == "0.4"
    assert request["c"] == intent["cloid"]
    assert request["t"] == {"limit": {"tif": "Gtc"}}
    assert intent["action_preview"]["signing"]["server_can_sign"] is False
    assert intent["execution_path"]["signature_stored"] is False
    event_types = [event["type"] for event in intent["events"]]
    assert event_types == ["intent_created", "risk_passed"]

    duplicate = client.post(
        "/api/v1/execution/order-intents",
        json=_intent_payload(wallet["id"], client_order_id=intent["cloid"]),
    )
    assert duplicate.status_code == 409
    assert duplicate.json()["error"]["code"] == "duplicate_client_order_id"


def other_email(client: TestClient) -> str:
    """Read the signed-in user's email from /auth/me (helper for isolated clients)."""
    response = client.get("/api/v1/auth/me")
    assert response.status_code == 200
    return response.json()["data"]["user"]["email"]


def test_order_intent_submission_reconciliation_and_failure_paths(
    client: TestClient, fake_adapter: FakeAdapter
) -> None:
    register(client, unique_email("flow"))
    _, wallet = link_wallet(client)

    status, body = _create_intent(client, wallet["id"], size="0.1", notional_usd=None)
    assert status == 201
    intent = body["data"]["intent"]
    cloid = intent["cloid"]
    assert intent["size"] == "0.1"

    before = client.post(f"/api/v1/execution/order-intents/{intent['id']}/reconcile")
    assert before.status_code == 409
    assert before.json()["error"]["code"] == "intent_not_submitted"

    fake_adapter.statuses = ["open", "filled"]
    venue_response = {
        "status": "ok",
        "response": {"type": "order", "data": {"statuses": [{"resting": {"oid": 777, "cloid": cloid}}]}},
    }
    submitted = client.post(
        f"/api/v1/execution/order-intents/{intent['id']}/submission",
        json={"outcome": "ok", "venue_response": venue_response},
    )
    assert submitted.status_code == 200, submitted.text
    confirmed = submitted.json()["data"]["intent"]
    assert confirmed["status"] == "confirmed_open"
    assert confirmed["venue_oid"] == 777
    assert confirmed["reconciliation"]["status"] == "found"
    assert confirmed["reconciliation"]["venue_status"] == "open"
    event_types = [event["type"] for event in confirmed["events"]]
    assert "submission_reported" in event_types
    assert "reconciled" in event_types

    resubmit = client.post(
        f"/api/v1/execution/order-intents/{intent['id']}/submission",
        json={"outcome": "ok", "venue_response": venue_response},
    )
    assert resubmit.status_code == 409
    assert resubmit.json()["error"]["code"] == "intent_already_recorded"

    filled = client.post(f"/api/v1/execution/order-intents/{intent['id']}/reconcile")
    assert filled.status_code == 200
    filled_intent = filled.json()["data"]["intent"]
    assert filled_intent["status"] == "confirmed_filled"
    assert filled_intent["reconciliation"]["venue_status"] == "filled"

    # A venue-level order error arrives inside HTTP 200; it must not be called accepted.
    error_intent = _create_intent(client, wallet["id"], size="0.1", notional_usd=None)[1]["data"]["intent"]
    error_response = {
        "status": "ok",
        "response": {
            "type": "order",
            "data": {"statuses": [{"error": "Order must have minimum value of $10."}]},
        },
    }
    failed = client.post(
        f"/api/v1/execution/order-intents/{error_intent['id']}/submission",
        json={"outcome": "ok", "venue_response": error_response},
    )
    assert failed.status_code == 200
    failed_intent = failed.json()["data"]["intent"]
    assert failed_intent["status"] == "submit_failed"
    assert failed_intent["rejection_code"] == "venue_rejected"
    assert "minimum value of $10" in failed_intent["rejection_message"]

    # Browser-reported rejection path.
    wallet_rejected_intent = _create_intent(client, wallet["id"], size="0.1", notional_usd=None)[1]["data"][
        "intent"
    ]
    rejected = client.post(
        f"/api/v1/execution/order-intents/{wallet_rejected_intent['id']}/submission",
        json={"outcome": "error", "venue_response": {"message": "User rejected the request."}},
    )
    assert rejected.status_code == 200
    assert rejected.json()["data"]["intent"]["status"] == "submit_failed"

    # Submission accepted but reconciliation unavailable keeps an honest reported status.
    fake_adapter.status_error = VenueAdapterError("venue_unreachable", "testnet info timed out", 502)
    unreconciled_intent = _create_intent(client, wallet["id"], size="0.1", notional_usd=None)[1]["data"][
        "intent"
    ]
    unreconciled = client.post(
        f"/api/v1/execution/order-intents/{unreconciled_intent['id']}/submission",
        json={"outcome": "ok", "venue_response": venue_response},
    )
    assert unreconciled.status_code == 200
    unreconciled_data = unreconciled.json()["data"]["intent"]
    assert unreconciled_data["status"] == "submitted"
    assert unreconciled_data["reconciliation"]["status"] == "unavailable"
    assert unreconciled_data["reconciliation"]["error_code"] == "venue_unreachable"

    # Transport ambiguity is recorded as unknown, never as failure or success,
    # and remains reconcilable by cloid.
    fake_adapter.status_error = None
    unknown_intent = _create_intent(client, wallet["id"], size="0.1", notional_usd=None)[1]["data"]["intent"]
    unknown = client.post(
        f"/api/v1/execution/order-intents/{unknown_intent['id']}/submission",
        json={
            "outcome": "unknown",
            "venue_response": {"error": "Request timed out after 15000 ms", "stage": "transport"},
        },
    )
    assert unknown.status_code == 200, unknown.text
    unknown_data = unknown.json()["data"]["intent"]
    assert unknown_data["status"] == "submission_unknown"
    assert unknown_data["rejection_code"] is None
    assert unknown_data["reconciliation"] is None
    fake_adapter.statuses = ["open"]
    resolved_unknown = client.post(f"/api/v1/execution/order-intents/{unknown_intent['id']}/reconcile")
    assert resolved_unknown.status_code == 200, resolved_unknown.text
    assert resolved_unknown.json()["data"]["intent"]["status"] == "confirmed_open"
    assert resolved_unknown.json()["data"]["intent"]["reconciliation"]["status"] == "found"

    fake_adapter.statuses = ["unknownOid"]
    missing_intent = _create_intent(client, wallet["id"], size="0.1", notional_usd=None)[1]["data"]["intent"]
    missing_unknown = client.post(
        f"/api/v1/execution/order-intents/{missing_intent['id']}/submission",
        json={"outcome": "unknown", "venue_response": {"error": "Request timed out"}},
    )
    assert missing_unknown.status_code == 200
    still_missing = client.post(f"/api/v1/execution/order-intents/{missing_intent['id']}/reconcile")
    assert still_missing.status_code == 200
    assert still_missing.json()["data"]["intent"]["status"] == "submission_unknown"
    assert still_missing.json()["data"]["intent"]["reconciliation"]["status"] == "not_found"

    # Intent expiry and cancellation are explicit terminal transitions.
    fake_adapter.status_error = None
    expiring = _create_intent(client, wallet["id"], size="0.1", notional_usd=None)[1]["data"]["intent"]
    with SessionLocal() as db:
        row = db.execute(select(OrderIntent).where(OrderIntent.id == expiring["id"])).scalar_one()
        row.expires_at = datetime.now(UTC) - timedelta(seconds=1)
        db.commit()
    fake_adapter.statuses = ["open"]
    expired_submission = client.post(
        f"/api/v1/execution/order-intents/{expiring['id']}/submission",
        json={"outcome": "ok", "venue_response": venue_response},
    )
    # A signed submission that lands after the TTL must still be recorded and
    # reconciled; discarding it would leave a possible venue order untracked.
    assert expired_submission.status_code == 200, expired_submission.text
    expired_intent = expired_submission.json()["data"]["intent"]
    assert expired_intent["status"] == "confirmed_open"
    assert "submission_after_expiry" in [event["type"] for event in expired_intent["events"]]

    cancellable = _create_intent(client, wallet["id"], size="0.1", notional_usd=None)[1]["data"]["intent"]
    cancelled = client.post(f"/api/v1/execution/order-intents/{cancellable['id']}/cancel")
    assert cancelled.status_code == 200
    assert cancelled.json()["data"]["intent"]["status"] == "cancelled"
    # A cancel races with a wallet submission: the signed result is recorded,
    # not dropped, and the audit trail says the cancel came first.
    fake_adapter.statuses = ["open"]
    after_cancel = client.post(
        f"/api/v1/execution/order-intents/{cancellable['id']}/submission",
        json={"outcome": "ok", "venue_response": venue_response},
    )
    assert after_cancel.status_code == 200, after_cancel.text
    assert after_cancel.json()["data"]["intent"]["status"] == "confirmed_open"
    assert "submission_after_cancel" in [
        event["type"] for event in after_cancel.json()["data"]["intent"]["events"]
    ]

    # A user only sees their own intents.
    with CsrfTestClient(client.app) as other:
        register(other, unique_email("other2"))
        assert other.get(f"/api/v1/execution/order-intents/{intent['id']}").status_code == 404
        assert other.get("/api/v1/execution/order-intents").json()["data"]["intents"] == []

    # Reconcile never confirms a different order's status for this intent.
    mismatch_intent = _create_intent(client, wallet["id"], size="0.1", notional_usd=None)[1]["data"]["intent"]
    fake_adapter.statuses = ["open"]
    fake_adapter.cloid_override = "0x" + "ab" * 16
    mismatched = client.post(
        f"/api/v1/execution/order-intents/{mismatch_intent['id']}/submission",
        json={"outcome": "ok", "venue_response": venue_response},
    )
    assert mismatched.status_code == 200, mismatched.text
    mismatch_body = mismatched.json()["data"]["intent"]
    assert mismatch_body["status"] == "submitted"
    assert mismatch_body["reconciliation"]["status"] == "cloid_mismatch"
    assert mismatch_body["reconciliation"]["cloid_matches"] is False
    fake_adapter.cloid_override = None

    # A status payload without a cloid cannot be confirmed for this intent.
    missing_cloid_intent = _create_intent(client, wallet["id"], size="0.1", notional_usd=None)[1]["data"][
        "intent"
    ]
    fake_adapter.statuses = ["open"]
    fake_adapter.omit_cloid = True
    missing_cloid = client.post(
        f"/api/v1/execution/order-intents/{missing_cloid_intent['id']}/submission",
        json={"outcome": "ok", "venue_response": venue_response},
    )
    assert missing_cloid.status_code == 200, missing_cloid.text
    missing_cloid_body = missing_cloid.json()["data"]["intent"]
    assert missing_cloid_body["status"] == "submitted"
    assert missing_cloid_body["reconciliation"]["status"] == "cloid_mismatch"
    fake_adapter.omit_cloid = False

    # Non-finite decimals are rejected at validation, never written to SQL.
    raw_body = json.dumps(
        {
            **_intent_payload(wallet["id"], size="0.1", notional_usd=None),
            "limit_price": float("inf"),
        }
    ).replace("Infinity", "Infinity")
    invalid_number = client.post(
        "/api/v1/execution/order-intents",
        content=raw_body,
        headers={"Content-Type": "application/json"},
    )
    # json.dumps emits non-standard Infinity; if the JSON parser rejects it the
    # result is still a client validation error, never a 500.
    assert invalid_number.status_code == 422, invalid_number.text


def test_submission_after_wallet_revocation_is_recorded_not_dropped(
    client: TestClient, fake_adapter: FakeAdapter
) -> None:
    register(client, unique_email("revoked-submit"))
    _, wallet = link_wallet(client)
    status_code, body = _create_intent(client, wallet["id"], size="0.1", notional_usd=None)
    assert status_code == 201, body
    intent = body["data"]["intent"]
    assert intent["status"] == "awaiting_signature"

    revoked = client.delete(f"/api/v1/wallets/{wallet['id']}")
    assert revoked.status_code == 200, revoked.text
    fake_adapter.statuses = ["open"]
    submitted = client.post(
        f"/api/v1/execution/order-intents/{intent['id']}/submission",
        json={"outcome": "ok", "venue_response": {"status": "ok", "response": {"type": "order"}}},
    )
    # The wallet may already have signed and sent the order. Dropping the
    # report would leave an untracked order at the venue, so it is recorded
    # with an explicit flag and reconciled instead.
    assert submitted.status_code == 200, submitted.text
    recorded = submitted.json()["data"]["intent"]
    assert recorded["status"] == "confirmed_open"
    assert recorded["venue_response"] is not None
    event_types = [event["type"] for event in recorded["events"]]
    assert "submission_after_wallet_revocation" in event_types


def test_client_order_id_is_scoped_per_wallet(client: TestClient, fake_adapter: FakeAdapter) -> None:
    register(client, unique_email("scope-a"))
    _, wallet_a = link_wallet(client)
    status, body = _create_intent(client, wallet_a["id"], size="0.1", notional_usd=None)
    assert status == 201
    cloid = body["data"]["intent"]["cloid"]

    with CsrfTestClient(client.app) as second:
        register(second, unique_email("scope-b"))
        _, wallet_b = link_wallet(second)
        created = second.post(
            "/api/v1/execution/order-intents",
            json=_intent_payload(wallet_b["id"], size="0.1", notional_usd=None, client_order_id=cloid),
        )
        assert created.status_code == 201, created.text
        assert created.json()["data"]["intent"]["cloid"] == cloid

        # Same wallet + same cloid still conflicts.
        duplicate = second.post(
            "/api/v1/execution/order-intents",
            json=_intent_payload(wallet_b["id"], size="0.1", notional_usd=None, client_order_id=cloid),
        )
        assert duplicate.status_code == 409
        assert duplicate.json()["error"]["code"] == "duplicate_client_order_id"


def test_risk_helpers_follow_hyperliquid_tick_lot_rules() -> None:
    assert decimal_places(Decimal("2500.00")) == 0
    assert decimal_places(Decimal("0.0012300")) == 5
    assert significant_figures(Decimal("1234.5")) == 5
    assert significant_figures(Decimal("0.001234")) == 4
    assert significant_figures(Decimal("123456")) == 6

    meta = {
        "universe": [
            {"name": "SOL", "szDecimals": 2, "maxLeverage": 10},
            {"name": "kPEPE", "szDecimals": 0, "maxLeverage": 10},
        ]
    }
    asset, entry = resolve_perp_asset("kPEPE-USD", meta)
    assert asset.name == "kPEPE"
    assert asset.index == 1
    assert entry["szDecimals"] == 0
    assert resolve_perp_asset("kpepe", meta)[0].name == "kPEPE"
    assert resolve_perp_asset("SOL", meta)[0].index == 0
    with pytest.raises(VenueAdapterError) as exc:
        resolve_perp_asset("PEPE", meta)
    assert exc.value.code == "asset_not_listed"

    # Integer prices are valid regardless of significant figures; non-integer
    # prices must respect both significant figures and decimal limits.
    from app.services.execution.risk import OrderRiskInput, evaluate_order_risk

    eth = PerpAsset(name="ETH", index=4, sz_decimals=4, max_leverage=25)

    def report(price: str, size: str = "0.1") -> object:
        price_dec = Decimal(price)
        size_dec = Decimal(size)
        return evaluate_order_risk(
            OrderRiskInput(
                asset=eth,
                size=size_dec,
                limit_price=price_dec,
                notional_usd=size_dec * price_dec,
                leverage=Decimal("2"),
                max_notional_usd=Decimal("1000000"),
                wallet_verified=True,
                network_allowed=True,
            )
        )

    assert report("123456").passed is True
    assert report("2500.1").passed is True
    assert report("2500.12").rejection_code == "price_precision"
    assert report("1234.56").rejection_code == "price_precision"
    assert report("2500.123").rejection_code == "price_precision"
    assert report("2500", size="0.12345").rejection_code == "size_precision"


def _unused_user_lookup(email: str) -> User | None:
    # Kept only to make the test module's model imports explicit for type checkers.
    with SessionLocal() as db:
        return db.execute(select(User).where(User.email == email)).scalar_one_or_none()


def _position(coin: str, szi: str) -> dict:
    return {
        "coin": coin,
        "szi": szi,
        "entryPx": "2500",
        "positionValue": "250",
        "unrealizedPnl": "0",
        "marginUsed": "50",
        "leverage": {"type": "cross", "value": 5},
    }


def _trigger_payload(wallet_id: str, **overrides: object) -> dict:
    payload: dict[str, object] = {
        "venue": "hyperliquid",
        "network": "testnet",
        "wallet_link_id": wallet_id,
        "symbol": "ETH-USD",
        "side": "sell",
        "order_type": "trigger",
        "size": "0.04",
        "trigger_kind": "tp",
        "trigger_px": "2600",
        "reduce_only": True,
    }
    payload.update(overrides)
    return payload


def test_trigger_take_profit_long_builds_reduce_only_trigger_request(
    client: TestClient, fake_adapter: FakeAdapter
) -> None:
    register(client)
    _, wallet = link_wallet(client)
    fake_adapter.account_positions = [_position("ETH", "0.1")]
    response = client.post(
        "/api/v1/execution/order-intents",
        json=_trigger_payload(wallet["id"]),
    )
    assert response.status_code == 201, response.text
    body = response.json()["data"]["intent"]
    assert body["status"] == "awaiting_signature"
    assert body["order_type"] == "trigger"
    assert body["trigger_kind"] == "tp"
    assert body["trigger_px"] == "2600"
    assert body["trigger_is_market"] is True
    assert body["reduce_only"] is True
    assert body["side"] == "sell"
    assert body["size"] == "0.04"
    # Worst-fill guard for a closing sell is 10% below the trigger.
    assert body["limit_price"] == "2340"
    assert body["notional_usd"] == "104"
    checks = {check["code"]: check for check in body["risk_checks"]}
    assert checks["position_exists"]["passed"] is True
    assert checks["position_side"]["passed"] is True
    assert checks["size_within_position"]["passed"] is True
    assert checks["trigger_side"]["passed"] is True
    assert checks["trigger_reference"]["passed"] is True
    preview = body["action_preview"]
    assert preview["available"] is True
    assert preview["order_type"] == "trigger"
    assert preview["trigger"]["kind"] == "tp"
    assert preview["trigger"]["trigger_px"] == "2600"
    assert preview["trigger"]["execution_price"] == "2340"
    assert preview["trigger"]["guard_bps"] == 1000
    assert preview["trigger"]["reference_mark"] == "2500"
    assert preview["request"] == {
        "a": 4,
        "b": False,
        "p": "2340",
        "s": "0.04",
        "r": True,
        "t": {"trigger": {"isMarket": True, "triggerPx": "2600", "tpsl": "tp"}},
        "c": preview["cloid"],
    }
    assert preview["signing"]["server_can_sign"] is False
    assert any("mark price" in note for note in preview["notes"])
    assert any("10% guard" in note for note in preview["notes"])
    assert "mark:ETH-USD" in fake_adapter.calls


def test_trigger_stop_loss_short_builds_buy_guard_above_trigger(
    client: TestClient, fake_adapter: FakeAdapter
) -> None:
    register(client)
    _, wallet = link_wallet(client)
    fake_adapter.account_positions = [_position("ETH", "-0.2")]
    response = client.post(
        "/api/v1/execution/order-intents",
        json=_trigger_payload(wallet["id"], side="buy", size="0.1", trigger_kind="sl", trigger_px="2600"),
    )
    assert response.status_code == 201, response.text
    body = response.json()["data"]["intent"]
    assert body["status"] == "awaiting_signature"
    # Closing buy worst-fill guard sits 10% above the trigger.
    assert body["limit_price"] == "2860"
    request = body["action_preview"]["request"]
    assert request["b"] is True
    assert request["p"] == "2860"
    assert request["t"]["trigger"] == {"isMarket": True, "triggerPx": "2600", "tpsl": "sl"}


def test_trigger_rejects_invalid_shapes_and_missing_position(
    client: TestClient, fake_adapter: FakeAdapter
) -> None:
    register(client)
    _, wallet = link_wallet(client)
    url = "/api/v1/execution/order-intents"

    # Not reduce-only is rejected before any venue read.
    not_reduce = client.post(url, json=_trigger_payload(wallet["id"], reduce_only=False))
    assert not_reduce.status_code == 422
    assert not_reduce.json()["error"]["code"] == "trigger_requires_reduce_only"
    assert fake_adapter.calls == []

    # Trigger needs an explicit size and rejects client-supplied limits/leverage.
    no_size_payload = {k: v for k, v in _trigger_payload(wallet["id"]).items() if k != "size"}
    no_size_payload["notional_usd"] = "100"
    no_size = client.post(url, json=no_size_payload)
    assert no_size.status_code == 422
    assert no_size.json()["error"]["code"] == "trigger_requires_size"

    with_limit = client.post(url, json=_trigger_payload(wallet["id"], limit_price="2600"))
    assert with_limit.status_code == 422
    assert with_limit.json()["error"]["code"] == "trigger_limit_price_server_computed"

    with_leverage = client.post(url, json=_trigger_payload(wallet["id"], leverage=2))
    assert with_leverage.status_code == 422
    assert with_leverage.json()["error"]["code"] == "trigger_leverage_not_applicable"

    missing_kind = client.post(
        url, json={k: v for k, v in _trigger_payload(wallet["id"]).items() if k != "trigger_kind"}
    )
    assert missing_kind.status_code == 422
    assert missing_kind.json()["error"]["code"] == "invalid_trigger_order"

    # Non-trigger orders must not carry trigger fields.
    mixed = client.post(
        "/api/v1/execution/order-intents",
        json=_intent_payload(wallet["id"], trigger_kind="tp", trigger_px="2600"),
    )
    assert mixed.status_code == 422
    assert mixed.json()["error"]["code"] == "trigger_fields_require_trigger_order"

    # No open position: risk rejects, intent persisted as rejected.
    status, body = _create_intent(
        client,
        wallet["id"],
        order_type="trigger",
        side="sell",
        size="0.04",
        trigger_kind="tp",
        trigger_px="2600",
        reduce_only=True,
        notional_usd=None,
        limit_price=None,
        leverage=None,
    )
    assert status == 201
    intent = body["data"]["intent"]
    assert intent["status"] == "rejected"
    assert intent["rejection_code"] == "position_exists"
    checks = {check["code"]: check for check in intent["risk_checks"]}
    assert checks["position_exists"]["passed"] is False
    assert "No open ETH position" in checks["position_exists"]["detail"]


def test_trigger_risk_rejects_wrong_side_size_trigger_and_precision(
    client: TestClient, fake_adapter: FakeAdapter
) -> None:
    register(client)
    _, wallet = link_wallet(client)
    url = "/api/v1/execution/order-intents"
    fake_adapter.account_positions = [_position("ETH", "0.1")]

    base = _trigger_payload(wallet["id"])

    wrong_side = client.post(url, json={**base, "side": "buy"})
    assert wrong_side.status_code == 201
    intent = wrong_side.json()["data"]["intent"]
    assert intent["status"] == "rejected"
    assert intent["rejection_code"] == "position_side"

    too_big = client.post(url, json={**base, "size": "0.2"})
    intent = too_big.json()["data"]["intent"]
    assert intent["status"] == "rejected"
    assert intent["rejection_code"] == "size_within_position"

    wrong_trigger_direction = client.post(url, json={**base, "trigger_px": "2400"})
    intent = wrong_trigger_direction.json()["data"]["intent"]
    assert intent["status"] == "rejected"
    assert intent["rejection_code"] == "trigger_side"
    assert "must trigger above" in intent["rejection_message"]

    # ETH allows 2 price decimals; 2600.55 is fine, 2600.555 is not.
    imprecise = client.post(url, json={**base, "trigger_px": "2600.555"})
    intent = imprecise.json()["data"]["intent"]
    assert intent["status"] == "rejected"
    assert intent["rejection_code"] == "trigger_price_precision"

    too_small = client.post(url, json={**base, "size": "0.001", "trigger_px": "2600"})
    intent = too_small.json()["data"]["intent"]
    assert intent["status"] == "rejected"
    assert intent["rejection_code"] == "min_notional"


def test_trigger_fails_closed_when_venue_mark_or_account_unavailable(
    client: TestClient, fake_adapter: FakeAdapter
) -> None:
    register(client)
    _, wallet = link_wallet(client)
    url = "/api/v1/execution/order-intents"
    base = _trigger_payload(wallet["id"])

    fake_adapter.account_positions = [_position("ETH", "0.2")]
    fake_adapter.mark_error = VenueAdapterError("venue_unavailable", "mark endpoint down", 502)
    response = client.post(url, json=base)
    intent = response.json()["data"]["intent"]
    assert intent["status"] == "rejected"
    assert intent["rejection_code"] == "trigger_reference"
    assert "mark endpoint down" in intent["rejection_message"]

    fake_adapter.mark_error = None
    fake_adapter.account_state_error = VenueAdapterError("venue_unavailable", "account endpoint down", 502)
    response = client.post(url, json=base)
    intent = response.json()["data"]["intent"]
    assert intent["status"] == "rejected"
    assert intent["rejection_code"] == "position_exists"
    assert "account endpoint down" in intent["rejection_message"]


def test_trigger_reconciliation_treats_waiting_for_trigger_as_open(
    client: TestClient, fake_adapter: FakeAdapter
) -> None:
    register(client)
    account, wallet = link_wallet(client)
    fake_adapter.account_positions = [_position("ETH", "0.1")]
    status, body = _create_intent(
        client,
        wallet["id"],
        order_type="trigger",
        side="sell",
        size="0.04",
        trigger_kind="tp",
        trigger_px="2600",
        reduce_only=True,
        notional_usd=None,
        limit_price=None,
        leverage=None,
    )
    assert status == 201
    intent = body["data"]["intent"]
    assert intent["status"] == "awaiting_signature"
    fake_adapter.statuses = ["waitingForTrigger"]
    subscribed = client.post(
        f"/api/v1/execution/order-intents/{intent['id']}/submission",
        json={
            "outcome": "ok",
            "venue_response": {
                "status": "ok",
                "response": {"type": "order", "data": {"statuses": [{"resting": {"oid": 777}}]}},
            },
        },
    )
    assert subscribed.status_code == 200, subscribed.text
    updated = subscribed.json()["data"]["intent"]
    assert updated["status"] == "confirmed_open"
    assert updated["reconciliation"]["venue_status"] == "waitingForTrigger"
