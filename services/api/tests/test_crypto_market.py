from __future__ import annotations

import time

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
    if path == "/coins/markets" and (params or {}).get("ids") != "hashnote-usyc":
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
    if path == "/search":
        if (params or {}).get("query") == "USYC":
            return {
                "coins": [
                    {"id": "usyc-other", "symbol": "USYC", "name": "Other", "market_cap_rank": 900},
                    {"id": "hashnote-usyc", "symbol": "USYC", "name": "Circle USYC", "market_cap_rank": 31},
                    {"id": "fake", "symbol": "USYX", "name": "Not it", "market_cap_rank": 1},
                ]
            }
        return {"coins": []}
    if path == "/coins/hashnote-usyc/ohlc":
        base_ms = (int(time.time() * 1_000) // 1_800_000) * 1_800_000 - 40 * 1_800_000
        rows = []
        for index in range(40):
            stamp = base_ms + index * 1_800_000
            price = 1.15 + index * 0.0001
            rows.append([stamp, price, price + 0.002, price - 0.001, price + 0.0005])
        rows.insert(5, ["bad", 1, 1, 1, 1])
        rows.insert(6, [rows[6][0], 0, 1.2, 1.1, 1.18])
        return rows
    if path == "/coins/markets" and (params or {}).get("ids") == "hashnote-usyc":
        return [
            {
                "id": "hashnote-usyc",
                "symbol": "usyc",
                "name": "Circle USYC",
                "current_price": 1.15,
                "price_change_percentage_24h": 0.02,
                "last_updated": "2026-12-18T14:00:00.000Z",
            }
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
    crypto_market._SYMBOL_CACHE.clear()
    yield
    crypto_market._CACHE.clear()
    crypto_market._SYMBOL_CACHE.clear()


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


def test_ohlcv_aggregate_marks_native_resolution_and_missing_volume(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(crypto_market, "_get", fake_get)
    payload = crypto_market.CryptoMarketService().ohlcv("usyc-usd", interval="1m", range_="1d")
    assert payload["data"]["symbol"] == "USYC-USD"
    assert payload["data"]["interval"] == "1m"
    bars = payload["data"]["bars"]
    assert len(bars) == 40
    assert all(bar["volume"] is None for bar in bars)
    assert all(isinstance(bar["time"], int) for bar in bars)
    assert [bar["time"] for bar in bars] == sorted(bar["time"] for bar in bars)
    meta = payload["meta"]
    assert meta["provider"] == "coingecko"
    assert meta["frequency"] == "30m"
    assert meta["bar_time_format"] == "epoch_seconds"
    assert meta["quality"]["status"] == "partial"
    assert meta["quality"]["excluded_rows"] == 2
    assert any("volume" in warning for warning in meta["warnings"])
    assert "aggregate" in meta["instrument"]["data_status_note"]


def test_ohlcv_unknown_asset_is_explicit(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(crypto_market, "_get", fake_get)
    with pytest.raises(ProviderError) as raised:
        crypto_market.CryptoMarketService().ohlcv("NOPE-USD", interval="1m", range_="1d")
    assert raised.value.code == "asset_not_found"
    assert raised.value.status_code == 404


def test_aggregate_quotes_do_not_synthesize_previous_close(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(crypto_market, "_get", fake_get)
    payload = crypto_market.CryptoMarketService().aggregate_quotes(["USYC-USD", "NOPE-USD"])
    assert len(payload["data"]["quotes"]) == 1
    quote = payload["data"]["quotes"][0]
    assert quote["data"]["symbol"] == "USYC-USD"
    assert quote["data"]["price"] == 1.15
    assert quote["data"]["previous_close"] is None
    assert quote["data"]["change"] is None
    assert quote["data"]["change_pct"] == 0.02
    assert quote["meta"]["provider"] == "coingecko"
    assert quote["meta"]["is_live"] is False
    assert payload["data"]["errors"][0]["symbol"] == "NOPE-USD"
    assert payload["data"]["errors"][0]["code"] == "asset_not_found"
    assert payload["meta"]["quality"]["status"] == "partial"
