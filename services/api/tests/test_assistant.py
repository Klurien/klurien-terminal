from __future__ import annotations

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
    def raise_for_status(self) -> None:
        return None

    def json(self) -> dict[str, Any]:
        return {
            "model": "local-model",
            "choices": [{"message": {"content": "Funding is a periodic perp payment."}}],
        }


class FakeClient:
    calls: list[dict[str, Any]] = []

    def __init__(self, timeout: float | None = None) -> None:
        self.timeout = timeout

    def __enter__(self) -> FakeClient:
        return self

    def __exit__(self, *exc: object) -> bool:
        return False

    def post(self, url: str, headers: dict[str, str], json: dict[str, Any]) -> FakeResponse:
        FakeClient.calls.append({"url": url, "headers": headers, "json": json})
        return FakeResponse()


def test_local_endpoint_needs_no_key(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    configure(monkeypatch, base_url="http://127.0.0.1:11434/v1", api_key=None)
    monkeypatch.setattr(assistant_module.httpx, "Client", FakeClient)
    register(client)
    response = client.post(
        "/api/v1/assistant/chat",
        json={"messages": [{"role": "user", "content": "What is funding?"}]},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["data"]["message"]["content"].startswith("Funding")
    assert body["data"]["model"] == "local-model"
    assert body["meta"]["provider"] == "self-hosted"
    call = FakeClient.calls[-1]
    assert call["url"] == "http://127.0.0.1:11434/v1/chat/completions"
    assert "Authorization" not in call["headers"]
    assert call["json"]["model"] == settings.assistant_model
