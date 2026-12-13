from __future__ import annotations

from fastapi.testclient import TestClient

from app.providers.registry import registry


def test_root_describes_service(client: TestClient) -> None:
    response = client.get("/")
    assert response.status_code == 200
    body = response.json()
    assert body["service"] == "Klurien Terminal API"
    assert body["health"] == "/health"


def test_instruments_list_and_detail(client: TestClient) -> None:
    listing = client.get("/api/v1/instruments", params={"limit": 5})
    assert listing.status_code == 200
    body = listing.json()
    assert body["meta"]["count"] == 5
    assert body["data"]["total"] >= 59
    first = body["data"]["instruments"][0]
    for key in ("symbol", "name", "asset_class", "currency", "units", "in_catalog"):
        assert key in first

    detail = client.get("/api/v1/instruments/AAPL")
    assert detail.status_code == 200
    instrument = detail.json()
    assert instrument["name"] == "Apple Inc."
    # Verified reference metadata; identifiers remain null rather than invented.
    assert instrument["country"] == "US"
    assert instrument["timezone"] == "America/New_York"
    assert instrument["trading_calendar"] == "XNYS"
    assert instrument["data_status"] == "prototype_public"
    assert instrument["isin"] is None
    assert instrument["figi"] is None


def test_unknown_instrument_returns_structured_404(client: TestClient) -> None:
    response = client.get("/api/v1/instruments/DOES-NOT-EXIST")
    assert response.status_code == 404
    body = response.json()
    assert body["error"]["code"] == "instrument_not_found"


def test_invalid_asset_class_is_rejected(client: TestClient) -> None:
    response = client.get("/api/v1/instruments", params={"asset_class": "spaceship"})
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "invalid_asset_class"


def test_ohlcv_parameter_validation(client: TestClient) -> None:
    bad_interval = client.get(
        "/api/v1/market/ohlcv", params={"symbol": "AAPL", "interval": "2h", "range": "1mo"}
    )
    assert bad_interval.status_code == 422
    assert bad_interval.json()["error"]["code"] == "validation_error"

    bad_range = client.get("/api/v1/market/ohlcv", params={"symbol": "AAPL", "interval": "1d", "range": "3y"})
    assert bad_range.status_code == 422


def test_health_reports_checks_without_network(client: TestClient, monkeypatch) -> None:
    monkeypatch.setattr(
        registry,
        "health",
        lambda: [
            {
                "provider": "fixture",
                "status": "ok",
                "latency_ms": 1.0,
                "detail": None,
                "checked_at": "2026-01-01T00:00:00Z",
            }
        ],
    )
    response = client.get("/health")
    assert response.status_code == 200
    body = response.json()["data"]
    assert body["status"] == "ok"
    assert body["checks"]["database"]["status"] == "ok"
    assert body["checks"]["cache"]["backend"] == "memory"
    assert body["checks"]["providers"][0]["provider"] == "fixture"
    assert isinstance(body["checks"]["data_freshness"], dict)


def test_provider_registry_metadata_is_licensed(client: TestClient, monkeypatch) -> None:
    monkeypatch.setattr(registry, "health", lambda: [])
    response = client.get("/api/v1/meta/providers")
    assert response.status_code == 200
    providers = response.json()["data"]["providers"]
    assert {item["id"] for item in providers} >= {"yahoo", "binance"}
    for item in providers:
        assert item["license"]["name"]
        assert item["license"]["terms_url"].startswith("http")
        assert item["delay_policy"]
        assert item["capabilities"]["asset_classes"]
        assert item["capabilities"]["intervals"]
        assert item["capabilities"]["realtime"] != "licensed_realtime"
        assert item["capabilities"]["redistribution"] == item["license"]["redistribution"]
        assert item["freshness"]["status"] in {"fresh", "stale", "unknown"}
    cnbc = {item["id"]: item for item in providers}["cnbc"]
    assert cnbc["capabilities"]["realtime"] == "delayed"
    assert cnbc["license"]["redistribution"] == "prohibited"
