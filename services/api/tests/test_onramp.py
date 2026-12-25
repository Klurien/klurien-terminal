from __future__ import annotations

import base64
import json
import time

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi import HTTPException
from fastapi.testclient import TestClient

from app.api.routes.onramp import _clear_onramp_throttle
from app.config import settings
from app.services.onramp import (
    build_cdp_jwt,
    create_onramp_session,
    onramp_config,
    request_coinbase_onramp_session,
)
from tests.test_identity import register, unique_email

VALID_ADDRESS = "0x1234567890abcdef1234567890abcdef12345678"


def ed25519_secret() -> tuple[Ed25519PrivateKey, str]:
    private = Ed25519PrivateKey.generate()
    raw_private = private.private_bytes(
        serialization.Encoding.Raw,
        serialization.PrivateFormat.Raw,
        serialization.NoEncryption(),
    )
    raw_public = private.public_key().public_bytes(
        serialization.Encoding.Raw,
        serialization.PublicFormat.Raw,
    )
    return private, base64.b64encode(raw_private + raw_public).decode("ascii")


def configure(monkeypatch: pytest.MonkeyPatch, secret: str | None = None) -> str:
    if secret is None:
        _, secret = ed25519_secret()
    monkeypatch.setattr(settings, "onramp_enabled", True)
    monkeypatch.setattr(settings, "cdp_api_key_id", "organizations/test-org/apiKeys/test-key")
    monkeypatch.setattr(settings, "cdp_api_key_secret", secret)
    return secret


@pytest.fixture(autouse=True)
def clear_throttle() -> None:
    _clear_onramp_throttle()
    yield
    _clear_onramp_throttle()


def test_config_reports_missing_configuration(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "onramp_enabled", True)
    monkeypatch.setattr(settings, "cdp_api_key_id", None)
    monkeypatch.setattr(settings, "cdp_api_key_secret", None)
    response = client.get("/api/v1/onramp/config")
    assert response.status_code == 200, response.text
    data = response.json()["data"]
    assert data["enabled"] is False
    assert data["status"] == "not_configured"
    assert data["missing_configuration"] == ["CDP_API_KEY_ID", "CDP_API_KEY_SECRET"]
    assert data["sign_in_required"] is True
    assert data["provider"]["name"] == "Coinbase Onramp"
    networks = {item["id"]: item for item in data["networks"]}
    assert set(networks) == {"base", "ethereum", "optimism", "polygon", "arbitrum"}
    assert [asset["symbol"] for asset in networks["base"]["assets"]] == ["USDC", "ETH"]
    assert [asset["symbol"] for asset in networks["arbitrum"]["assets"]] == ["ETH"]


def test_config_ready_with_ed25519_key_never_echoes_secret(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    secret = configure(monkeypatch)
    response = client.get("/api/v1/onramp/config")
    assert response.status_code == 200
    body = response.json()
    assert body["data"]["enabled"] is True
    assert body["data"]["status"] == "ready"
    assert body["data"]["missing_configuration"] == []
    assert body["meta"]["custody"] == "non_custodial"
    assert body["meta"]["server_can_sign"] is False
    assert secret not in response.text
    assert settings.cdp_api_key_id not in response.text


def test_config_reports_invalid_key_without_leaking_it(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    bad_secret = "not-a-valid-key"
    configure(monkeypatch, bad_secret)
    response = client.get("/api/v1/onramp/config")
    assert response.status_code == 200
    data = response.json()["data"]
    assert data["enabled"] is False
    assert data["status"] == "misconfigured"
    assert "CDP_API_KEY_SECRET" in data["configuration_error"]
    assert bad_secret not in response.text


def test_config_disabled_switch(monkeypatch: pytest.MonkeyPatch) -> None:
    configure(monkeypatch)
    monkeypatch.setattr(settings, "onramp_enabled", False)
    data = onramp_config()
    assert data["enabled"] is False
    assert data["status"] == "disabled"
    assert data["missing_configuration"] == []


def test_build_cdp_jwt_ed25519() -> None:
    private, secret = ed25519_secret()
    key_id = "organizations/org/apiKeys/key"
    issued = int(time.time())
    token = build_cdp_jwt(
        key_id,
        secret,
        "POST",
        "api.cdp.coinbase.com",
        "/platform/v2/onramp/sessions",
        now=issued,
    )
    payload = jwt.decode(
        token,
        private.public_key(),
        algorithms=["EdDSA"],
        audience="cdp_service",
    )
    assert payload["sub"] == key_id
    assert payload["iss"] == "cdp"
    assert payload["aud"] == ["cdp_service"]
    assert payload["nbf"] == issued
    assert payload["exp"] == issued + 120
    assert payload["uri"] == "POST api.cdp.coinbase.com/platform/v2/onramp/sessions"
    header = jwt.get_unverified_header(token)
    assert header["alg"] == "EdDSA"
    assert header["kid"] == key_id
    assert header["typ"] == "JWT"
    assert len(header["nonce"]) == 32


def test_build_cdp_jwt_ecdsa_legacy_pem() -> None:
    private = ec.generate_private_key(ec.SECP256R1())
    pem = private.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.TraditionalOpenSSL,
        serialization.NoEncryption(),
    ).decode("ascii")
    key_id = "organizations/org/apiKeys/key"
    token = build_cdp_jwt(key_id, pem, "POST", "api.cdp.coinbase.com", "/platform/v2/onramp/sessions")
    payload = jwt.decode(token, private.public_key(), algorithms=["ES256"], audience="cdp_service")
    assert payload["sub"] == key_id
    header = jwt.get_unverified_header(token)
    assert header["alg"] == "ES256"
    assert header["kid"] == key_id


def test_request_session_success_with_mock_transport() -> None:
    private, secret = ed25519_secret()
    captured: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured["method"] = request.method
        captured["url"] = str(request.url)
        captured["authorization"] = request.headers.get("authorization")
        captured["body"] = json.loads(request.content)
        return httpx.Response(
            200,
            json={"session": {"onrampUrl": "https://pay.coinbase.com/buy?sessionToken=test-token"}},
        )

    result = request_coinbase_onramp_session(
        VALID_ADDRESS,
        "base",
        "usdc",
        key_id="organizations/org/apiKeys/key",
        key_secret=secret,
        redirect_url="https://klurien-terminal.vercel.app/?deposit=return",
        transport=httpx.MockTransport(handler),
        now=int(time.time()),
    )
    assert captured["method"] == "POST"
    assert captured["url"] == "https://api.cdp.coinbase.com/platform/v2/onramp/sessions"
    assert captured["body"] == {
        "destinationAddress": VALID_ADDRESS,
        "destinationNetwork": "base",
        "purchaseCurrency": "USDC",
        "redirectUrl": "https://klurien-terminal.vercel.app/?deposit=return",
    }
    auth = str(captured["authorization"])
    assert auth.startswith("Bearer ")
    payload = jwt.decode(
        auth.removeprefix("Bearer "),
        private.public_key(),
        algorithms=["EdDSA"],
        audience="cdp_service",
    )
    assert payload["uri"] == "POST api.cdp.coinbase.com/platform/v2/onramp/sessions"
    assert result == {
        "provider": "coinbase_onramp",
        "provider_name": "Coinbase Onramp",
        "onramp_url": "https://pay.coinbase.com/buy?sessionToken=test-token",
        "network": "base",
        "network_label": "Base",
        "asset": "USDC",
        "address": VALID_ADDRESS,
        "single_use": True,
    }


def test_request_session_rejects_unexpected_checkout_host() -> None:
    _, secret = ed25519_secret()

    def handler(_: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"session": {"onrampUrl": "https://evil.example/buy"}})

    with pytest.raises(HTTPException) as excinfo:
        request_coinbase_onramp_session(
            VALID_ADDRESS,
            "base",
            "ETH",
            key_id="key",
            key_secret=secret,
            transport=httpx.MockTransport(handler),
        )
    assert excinfo.value.status_code == 502
    assert excinfo.value.detail["error"]["code"] == "onramp_invalid_response"


def test_request_session_surfaces_provider_error() -> None:
    _, secret = ed25519_secret()

    def handler(_: httpx.Request) -> httpx.Response:
        return httpx.Response(400, json={"error": {"message": "Region not supported"}})

    with pytest.raises(HTTPException) as excinfo:
        request_coinbase_onramp_session(
            VALID_ADDRESS,
            "ethereum",
            "USDC",
            key_id="key",
            key_secret=secret,
            transport=httpx.MockTransport(handler),
        )
    error = excinfo.value.detail["error"]
    assert excinfo.value.status_code == 502
    assert error["code"] == "onramp_provider_error"
    assert "Region not supported" in error["message"]


def test_request_session_rejects_unsupported_pair_and_bad_address() -> None:
    _, secret = ed25519_secret()
    with pytest.raises(HTTPException) as pair_error:
        request_coinbase_onramp_session(VALID_ADDRESS, "arbitrum", "USDC", key_id="key", key_secret=secret)
    assert pair_error.value.status_code == 422
    assert pair_error.value.detail["error"]["code"] == "unsupported_onramp_asset"

    with pytest.raises(HTTPException) as network_error:
        request_coinbase_onramp_session(VALID_ADDRESS, "solana", "USDC", key_id="key", key_secret=secret)
    assert network_error.value.detail["error"]["code"] == "unsupported_onramp_network"

    with pytest.raises(HTTPException) as address_error:
        request_coinbase_onramp_session(
            "0x0000000000000000000000000000000000000000",
            "base",
            "USDC",
            key_id="key",
            key_secret=secret,
        )
    assert address_error.value.detail["error"]["code"] == "invalid_address"


def test_session_route_requires_sign_in(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    configure(monkeypatch)
    response = client.post(
        "/api/v1/onramp/sessions",
        json={"address": VALID_ADDRESS, "network": "base", "asset": "USDC"},
    )
    assert response.status_code == 401


def test_session_route_fails_closed_when_not_configured(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "onramp_enabled", True)
    monkeypatch.setattr(settings, "cdp_api_key_id", None)
    monkeypatch.setattr(settings, "cdp_api_key_secret", None)
    register(client, unique_email("onramp"))
    response = client.post(
        "/api/v1/onramp/sessions",
        json={"address": VALID_ADDRESS, "network": "base", "asset": "USDC"},
    )
    assert response.status_code == 503
    error = response.json()["error"]
    assert error["code"] == "onramp_not_configured"
    assert "CDP_API_KEY_ID" in error["message"]


def test_session_route_requires_csrf(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    configure(monkeypatch)
    register(client, unique_email("onramp-csrf"))
    client.auto_csrf = False
    response = client.post(
        "/api/v1/onramp/sessions",
        json={"address": VALID_ADDRESS, "network": "base", "asset": "USDC"},
    )
    assert response.status_code == 403
    assert response.json()["error"]["code"] == "csrf_failed"


def test_session_route_validates_and_returns_single_use_link(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    configure(monkeypatch)
    register(client, unique_email("onramp-ok"))
    captured: dict[str, str] = {}

    def fake_create(address: str, network: str, asset: str) -> dict:
        captured.update(address=address, network=network, asset=asset)
        return {
            "provider": "coinbase_onramp",
            "provider_name": "Coinbase Onramp",
            "onramp_url": "https://pay.coinbase.com/buy?sessionToken=one-time",
            "network": network,
            "network_label": "Base",
            "asset": asset,
            "address": address,
            "single_use": True,
        }

    monkeypatch.setattr("app.api.routes.onramp.create_onramp_session", fake_create)
    response = client.post(
        "/api/v1/onramp/sessions",
        json={"address": VALID_ADDRESS, "network": "BASE", "asset": "usdc"},
    )
    assert response.status_code == 201, response.text
    body = response.json()
    assert captured == {"address": VALID_ADDRESS, "network": "base", "asset": "USDC"}
    assert body["data"]["onramp_url"].startswith("https://pay.coinbase.com/")
    assert body["meta"]["single_use"] is True
    assert body["meta"]["custody"] == "non_custodial"
    assert body["meta"]["server_can_sign"] is False
    assert body["meta"]["server_processes_payment"] is False

    bad_address = client.post(
        "/api/v1/onramp/sessions",
        json={"address": "0xnot-an-address", "network": "base", "asset": "USDC"},
    )
    assert bad_address.status_code == 422

    underscore_address = client.post(
        "/api/v1/onramp/sessions",
        json={"address": "0x" + "_" * 40, "network": "base", "asset": "USDC"},
    )
    assert underscore_address.status_code == 422


def test_session_route_throttles_per_user(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    configure(monkeypatch)
    register(client, unique_email("onramp-limit"))
    monkeypatch.setattr(settings, "onramp_sessions_per_minute", 2)
    monkeypatch.setattr(
        "app.api.routes.onramp.create_onramp_session",
        lambda address, network, asset: {
            "provider": "coinbase_onramp",
            "onramp_url": "https://pay.coinbase.com/buy?sessionToken=x",
            "network": network,
            "asset": asset,
            "address": address,
            "single_use": True,
        },
    )
    payload = {"address": VALID_ADDRESS, "network": "base", "asset": "USDC"}
    assert client.post("/api/v1/onramp/sessions", json=payload).status_code == 201
    assert client.post("/api/v1/onramp/sessions", json=payload).status_code == 201
    limited = client.post("/api/v1/onramp/sessions", json=payload)
    assert limited.status_code == 429
    assert limited.json()["error"]["code"] == "onramp_rate_limited"


def test_service_create_session_checks_config_before_provider(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "onramp_enabled", True)
    monkeypatch.setattr(settings, "cdp_api_key_id", "key")
    monkeypatch.setattr(settings, "cdp_api_key_secret", "definitely-invalid")
    with pytest.raises(HTTPException) as excinfo:
        create_onramp_session(VALID_ADDRESS, "base", "USDC")
    assert excinfo.value.status_code == 503
    assert excinfo.value.detail["error"]["code"] == "onramp_misconfigured"
