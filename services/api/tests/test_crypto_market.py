from __future__ import annotations

import pytest

from app.providers.base import ProviderError
from app.services import crypto_market


def fake_get(path: str, params: dict | None = None):
    if path == "/global":
        return {
            "data": {
                "total_market_cap": {"usd": 1_750_000_000_000},
                "total_volume": {"usd": 73_100_000_000},
                "market_cap_percentage": {"btc": 51.0, "eth": 9.98},
                "market_cap_change_percentage_24h_usd": 0.1,
                "active_cryptocurrencies": 20_737,
                "markets": 100_000,
            }
        }
    if path == "/coins/markets":
        return [
            {
                "id": "bitcoin",
                "symbol": "btc",
                "name": "Bitcoin",
                "current_price": 44_225.42,
                "market_cap": 890_000_000_000,
                "market_cap_rank": 1,
                "total_volume": 28_000_000_000,
                "price_change_percentage_24h_in_currency": 1.4,
                "sparkline_in_7d": {"price": [1.0, 2.0, 3.0]},
            }
        ]
    if path == "/search/trending":
        return {
            "coins": [
                {
                    "item": {
                        "id": "hyperliquid",
                        "coin_id": "hyperliquid",
                        "name": "Hyperliquid",
                        "symbol": "hype",
                        "market_cap_rank": 9,
                    }
                }
            ]
        }
    if path == "/coins/categories":
        return [
            {"id": "layer-1", "name": "Layer 1", "market_cap": 100, "market_cap_change_24h": 1.2},
            {"id": "ai", "name": "AI", "market_cap": 200, "market_cap_change_24h": -0.5},
        ]
    if path == "/coins/bitcoin":
        return {
            "id": "bitcoin",
            "symbol": "btc",
            "name": "Bitcoin",
            "image": {"large": "https://example.com/btc.png"},
            "market_cap_rank": 1,
            "categories": ["Cryptocurrency"],
            "description": {"en": "<p>Bitcoin is a <b>peer-to-peer</b> network.</p>"},
            "links": {"homepage": ["https://bitcoin.org"], "blockchain_site": ["https://explorer.example"]},
            "market_data": {
                "current_price": {"usd": 44_000},
                "market_cap": {"usd": 890_000_000_000},
                "total_volume": {"usd": 28_000_000_000},
                "ath": {"usd": 50_000},
                "atl": {"usd": 1},
                "circulating_supply": 20_000_000,
                "price_change_percentage_24h_in_currency": {"usd": 2.0},
                "sparkline_7d": {"price": [1, 2, 3, 4]},
            },
        }
    raise AssertionError(f"unexpected path {path}")


@pytest.fixture(autouse=True)
def clear_cache():
    crypto_market._CACHE.clear()
    yield
    crypto_market._CACHE.clear()


def test_overview_normalizes_and_attributes(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(crypto_market, "_get", fake_get)
    payload = crypto_market.CryptoMarketService().overview()
    global_stats = payload["data"]["global"]
    assert global_stats["market_cap_usd"] == 1_750_000_000_000
    assert global_stats["btc_dominance"] == 51.0
    row = payload["data"]["markets"][0]
    assert row["symbol"] == "BTC"
    assert row["price_change_pct_24h"] == 1.4
    assert row["sparkline_7d"] == [1.0, 2.0, 3.0]
    assert payload["data"]["trending"][0]["symbol"] == "HYPE"
    assert payload["meta"]["provider"] == "coingecko"
    assert payload["meta"]["is_live"] is False
    assert "CoinGecko" in payload["meta"]["license"]["attribution"]


def test_categories_sort_by_market_cap(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(crypto_market, "_get", fake_get)
    payload = crypto_market.CryptoMarketService().categories()
    assert [item["id"] for item in payload["data"]["categories"]] == ["ai", "layer-1"]


def test_markets_rejects_unknown_order() -> None:
    with pytest.raises(ProviderError) as raised:
        crypto_market.CryptoMarketService().markets(order="not-real")
    assert raised.value.code == "invalid_order"


def test_asset_strips_description_html(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(crypto_market, "_get", fake_get)
    payload = crypto_market.CryptoMarketService().asset("Bitcoin!")
    assert payload["data"]["id"] == "bitcoin"
    assert payload["data"]["description"] == "Bitcoin is a peer-to-peer network."
    assert payload["data"]["links"]["homepage"] == "https://bitcoin.org"
    assert payload["data"]["market"]["current_price"] == 44_000.0
