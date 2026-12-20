from __future__ import annotations

import json
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.api.routes import assistant as assistant_module
from app.config import settings
from tests.test_identity import register


def configure(monkeypatch: pytest.MonkeyPatch, *, base_url: str, api_key: str | None) -> None:
    monkeypatch.setattr(settings, "assistant_base_url", base_url)
    monkeypatch.setattr(settings, "assistant_api_key", api_key)


@pytest.mark.parametrize(
    ("base_url", "api_key", "configured", "provider"),
    [
        ("https://api.deepseek.com", None, False, "deepseek"),
        ("https://api.deepseek.com", "sk-test", True, "deepseek"),
        ("https://router.huggingface.co/v1", "hf-test", True, "huggingface"),
        ("http://127.0.0.1:11434/v1", None, True, "self-hosted"),
        ("http://localhost:8080/v1", "", True, "self-hosted"),
        ("https://models.example.com/v1", "key", True, "models.example.com"),
    ],
)
def test_endpoint_resolution(
    monkeypatch: pytest.MonkeyPatch,
    base_url: str,
    api_key: str | None,
    configured: bool,
    provider: str,
) -> None:
    configure(monkeypatch, base_url=base_url, api_key=api_key)
    resolved_base, resolved_key, resolved_provider = assistant_module.assistant_endpoint()
    assert resolved_base == base_url.rstrip("/")
    assert resolved_key == (api_key or None)
    assert resolved_provider == provider
    assert assistant_module.assistant_configured() is configured


def test_unconfigured_remote_endpoint_fails_closed(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    configure(monkeypatch, base_url="https://api.deepseek.com", api_key=None)
    register(client)
    response = client.post(
        "/api/v1/assistant/chat",
        json={"messages": [{"role": "user", "content": "What is funding?"}]},
    )
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "assistant_not_configured"


class FakeResponse:
    status_code = 200
    text = ""

    def __init__(self, payload: dict[str, Any]) -> None:
        self.payload = payload

    def raise_for_status(self) -> None:
        return None

    def json(self) -> dict[str, Any]:
        return self.payload


class FakeClient:
    calls: list[dict[str, Any]] = []
    responses: list[dict[str, Any]] = []

    def __init__(self, timeout: float | None = None) -> None:
        self.timeout = timeout

    def __enter__(self) -> FakeClient:
        return self

    def __exit__(self, *exc: object) -> bool:
        return False

    def post(self, url: str, headers: dict[str, str], json: dict[str, Any]) -> FakeResponse:
        FakeClient.calls.append({"url": url, "headers": headers, "json": json})
        return FakeResponse(FakeClient.responses.pop(0))


def final_message(content: str) -> dict[str, Any]:
    return {"model": "scripted", "choices": [{"message": {"role": "assistant", "content": content}}]}


def tool_call(name: str, arguments: str, call_id: str = "call_1") -> dict[str, Any]:
    return {
        "model": "scripted",
        "choices": [
            {
                "message": {
                    "role": "assistant",
                    "content": None,
                    "tool_calls": [
                        {
                            "id": call_id,
                            "type": "function",
                            "function": {"name": name, "arguments": arguments},
                        }
                    ],
                }
            }
        ],
    }


@pytest.fixture(autouse=True)
def reset_fake_client() -> None:
    FakeClient.calls = []
    FakeClient.responses = []


def test_local_endpoint_needs_no_key(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    configure(monkeypatch, base_url="http://127.0.0.1:11434/v1", api_key=None)
    monkeypatch.setattr(assistant_module.httpx, "Client", FakeClient)
    FakeClient.responses = [final_message("Funding is a periodic perp payment.")]
    register(client)
    response = client.post(
        "/api/v1/assistant/chat",
        json={"messages": [{"role": "user", "content": "What is funding?"}]},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["data"]["message"]["content"].startswith("Funding")
    assert body["data"]["model"] == "scripted"
    assert body["meta"]["provider"] == "self-hosted"
    call = FakeClient.calls[-1]
    assert call["url"] == "http://127.0.0.1:11434/v1/chat/completions"
    assert "Authorization" not in call["headers"]
    assert call["json"]["model"] == settings.assistant_model


def test_agent_runs_read_only_tool_and_reports_trace(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    configure(monkeypatch, base_url="https://router.huggingface.co/v1", api_key="hf-test")
    monkeypatch.setattr(assistant_module.httpx, "Client", FakeClient)
    FakeClient.responses = [
        tool_call("search_market", '{"query": "BTC"}'),
        final_message("BTC-USD is the spot crypto pair."),
    ]
    register(client)
    response = client.post(
        "/api/v1/assistant/chat",
        json={"messages": [{"role": "user", "content": "Which symbol is bitcoin?"}]},
    )
    assert response.status_code == 200, response.text
    data = response.json()["data"]
    assert data["agentic"] is True
    assert data["actions"] == []
    assert data["trace"][0]["tool"] == "search_market"
    assert data["trace"][0]["ok"] is True
    # The second call carries the tool result back to the model.
    second = FakeClient.calls[-1]["json"]["messages"]
    assert second[-1]["role"] == "tool"
    assert second[-1]["tool_call_id"] == "call_1"
    assert FakeClient.calls[0]["headers"]["Authorization"] == "Bearer hf-test"


def test_market_overview_tool_reads_service(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    class FakeCryptoMarket:
        def overview(self) -> dict[str, Any]:
            return {
                "data": {
                    "global": {
                        "market_cap_usd": 3.5e12,
                        "market_cap_change_24h_pct": 1.8,
                        "btc_dominance": 55.2,
                    },
                    "markets": [
                        {
                            "symbol": "BTC",
                            "name": "Bitcoin",
                            "current_price": 100_000.0,
                            "price_change_pct_24h": 1.2,
                            "market_cap_rank": 1,
                        }
                    ],
                    "trending": [{"symbol": "XYZ", "name": "Trend Coin"}],
                },
                "meta": {
                    "provider": "coingecko",
                    "source": "CoinGecko public API",
                    "retrieved_at": "2026-01-01T00:00:00Z",
                },
            }

    configure(monkeypatch, base_url="https://router.huggingface.co/v1", api_key="hf-test")
    monkeypatch.setattr(assistant_module.httpx, "Client", FakeClient)
    monkeypatch.setattr(assistant_module, "CryptoMarketService", FakeCryptoMarket)
    FakeClient.responses = [
        tool_call("get_market_overview", "{}"),
        final_message("Total crypto market cap is about $3.5T today."),
    ]
    register(client)
    response = client.post(
        "/api/v1/assistant/chat",
        json={"messages": [{"role": "user", "content": "How is the crypto market doing?"}]},
    )
    assert response.status_code == 200, response.text
    data = response.json()["data"]
    assert data["trace"][0]["tool"] == "get_market_overview"
    assert data["trace"][0]["ok"] is True
    tool_message = next(
        message for message in FakeClient.calls[-1]["json"]["messages"] if message["role"] == "tool"
    )
    tool_payload = json.loads(tool_message["content"])
    assert tool_payload["top_assets"][0]["symbol"] == "BTC"
    assert tool_payload["trending"][0]["symbol"] == "XYZ"


def test_agent_queues_whitelisted_ui_action(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    configure(monkeypatch, base_url="https://router.huggingface.co/v1", api_key="hf-test")
    monkeypatch.setattr(assistant_module.httpx, "Client", FakeClient)
    FakeClient.responses = [
        tool_call("propose_ui_action", '{"type": "open_view", "view": "news"}'),
        final_message("Opened the News chip."),
    ]
    register(client)
    response = client.post(
        "/api/v1/assistant/chat",
        json={"messages": [{"role": "user", "content": "Show me the news"}]},
    )
    assert response.status_code == 200, response.text
    assert response.json()["data"]["actions"] == [{"type": "open_view", "view": "news"}]


def test_agent_rejects_unlisted_ui_action(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    configure(monkeypatch, base_url="https://router.huggingface.co/v1", api_key="hf-test")
    monkeypatch.setattr(assistant_module.httpx, "Client", FakeClient)
    FakeClient.responses = [
        tool_call("propose_ui_action", '{"type": "open_view", "view": "admin"}'),
        final_message("I cannot open that."),
    ]
    register(client)
    response = client.post(
        "/api/v1/assistant/chat",
        json={"messages": [{"role": "user", "content": "Open admin"}]},
    )
    assert response.status_code == 200, response.text
    data = response.json()["data"]
    assert data["actions"] == []
    assert data["trace"][0]["ok"] is False


def test_toolset_contains_no_execution_tools() -> None:
    names = {schema["function"]["name"] for schema in assistant_module.TOOL_SCHEMAS}
    assert names == set(assistant_module.TOOL_EXECUTORS)
    for forbidden in ("place_order", "cancel_order", "submit_order", "sign_order", "transfer"):
        assert forbidden not in names


def test_tool_budget_is_bounded() -> None:
    assert assistant_module.MAX_TOOL_ROUNDS <= 6
    assert assistant_module.MAX_TOOL_CALLS <= 12
    assert assistant_module.MAX_TOOL_RESULT_CHARS <= 8000
