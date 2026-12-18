from __future__ import annotations

import pytest

from app.services import crypto_catalog

BINANCE = {
    "symbols": [
        {
            "symbol": "BTCUSDT",
            "baseAsset": "BTC",
            "quoteAsset": "USDT",
            "status": "TRADING",
            "isSpotTradingAllowed": True,
        },
        {
            "symbol": "ETHUSDC",
            "baseAsset": "ETH",
            "quoteAsset": "USDC",
            "status": "TRADING",
            "isSpotTradingAllowed": True,
        },
        {
            "symbol": "ETHUSDT",
            "baseAsset": "ETH",
            "quoteAsset": "USDT",
            "status": "TRADING",
            "isSpotTradingAllowed": True,
        },
        {
            "symbol": "ABC3LUSDT",
            "baseAsset": "ABC3L",
            "quoteAsset": "USDT",
            "status": "TRADING",
            "isSpotTradingAllowed": True,
        },
        {
            "symbol": "USDCUSDT",
            "baseAsset": "USDC",
            "quoteAsset": "USDT",
            "status": "TRADING",
            "isSpotTradingAllowed": True,
        },
        {
            "symbol": "XRPBUSD",
            "baseAsset": "XRP",
            "quoteAsset": "BUSD",
            "status": "TRADING",
            "isSpotTradingAllowed": True,
        },
    ]
}

COINBASE = [
    {"id": "BTC-USD", "base_currency": "BTC", "quote_currency": "USD", "status": "online"},
    {"id": "ETH-USD", "base_currency": "ETH", "quote_currency": "USD", "status": "online"},
    {"id": "SOL-USD", "base_currency": "SOL", "quote_currency": "USD", "status": "offline"},
]

KRAKEN = {
    "result": {
        "XXBTZUSD": {"wsname": "XBT/USD"},
        "ETHUSD": {"wsname": "ETH/USD"},
        "EURUSD": {"wsname": "EUR/USD"},
    }
}

HYPERLIQUID = {"universe": [{"name": "BTC"}, {"name": "ETH"}, {"name": "SOL"}, {"name": "kPEPE"}]}


@pytest.fixture(autouse=True)
def clear_catalog_cache():
    crypto_catalog._CACHE = None
    yield
    crypto_catalog._CACHE = None


def fake_http(method: str, url: str, **kwargs):
    if url == crypto_catalog.SOURCE_URLS["binance"]:
        return BINANCE
    if url == crypto_catalog.SOURCE_URLS["coinbase"]:
        return COINBASE
    if url == crypto_catalog.SOURCE_URLS["kraken"]:
        return KRAKEN
    if url == crypto_catalog.SOURCE_URLS["hyperliquid"]:
        assert method == "POST"
        assert kwargs.get("json") == {"type": "meta"}
        return HYPERLIQUID
    raise AssertionError(f"Unexpected URL {url}")


def test_catalog_merges_venues_and_prefers_usdt(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(crypto_catalog, "_http_json", fake_http)
    payload = crypto_catalog.get_crypto_catalog()
    assets = {item["symbol"]: item for item in payload["data"]["assets"]}

    assert payload["meta"]["count"] == 4
    assert set(assets) == {"BTC-USD", "ETH-USD", "SOL-USD", "KPEPE-USD"}
    assert set(assets["BTC-USD"]["venues"]) == {"binance", "coinbase", "kraken", "hyperliquid"}
    assert assets["BTC-USD"]["venues"]["kraken"]["symbol"] == "XBT/USD"
    assert assets["ETH-USD"]["venues"]["binance"] == {"symbol": "ETHUSDT", "quote": "USDT"}
    assert assets["SOL-USD"]["venues"] == {"hyperliquid": {"symbol": "SOL", "quote": "USD"}}
    assert assets["KPEPE-USD"]["venues"]["hyperliquid"]["symbol"] == "kPEPE"
    assert payload["meta"]["sources"]["binance"]["status"] == "ok"


def test_catalog_is_cached(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(crypto_catalog, "_http_json", fake_http)
    first = crypto_catalog.get_crypto_catalog()
    second = crypto_catalog.get_crypto_catalog()
    assert first["meta"]["cache"] == "miss"
    assert second["meta"]["cache"] == "memory_hit"


def test_catalog_partial_failure_is_explicit(monkeypatch: pytest.MonkeyPatch) -> None:
    def partial(method: str, url: str, **kwargs):
        if url == crypto_catalog.SOURCE_URLS["kraken"]:
            raise RuntimeError("kraken down")
        return fake_http(method, url, **kwargs)

    monkeypatch.setattr(crypto_catalog, "_http_json", partial)
    payload = crypto_catalog.get_crypto_catalog()
    assets = {item["symbol"]: item for item in payload["data"]["assets"]}
    assert "kraken" not in assets["BTC-USD"]["venues"]
    assert payload["meta"]["sources"]["kraken"] == {"status": "error", "markets": 0}
    assert any("kraken" in warning for warning in payload["meta"]["warnings"])
