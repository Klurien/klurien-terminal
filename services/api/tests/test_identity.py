from __future__ import annotations

import uuid

from fastapi.testclient import TestClient

from app.db import SessionLocal
from app.models import User


def unique_email(prefix: str = "analyst") -> str:
    return f"{prefix}-{uuid.uuid4().hex[:10]}@example.com"


def register(client: TestClient, email: str | None = None, password: str = "correct-horse-battery") -> dict:
    response = client.post(
        "/api/v1/auth/register",
        json={
            "email": email or unique_email(),
            "password": password,
            "display_name": "Test Analyst",
        },
    )
    assert response.status_code == 201, response.text
    return response.json()


def test_register_login_logout_flow(client: TestClient) -> None:
    email = unique_email()
    body = register(client, email)
    assert body["data"]["authenticated"] is True
    assert body["data"]["user"]["email"] == email
    assert "password_hash" not in body["data"]["user"]

    me = client.get("/api/v1/auth/me")
    assert me.status_code == 200
    assert me.json()["data"]["user"]["email"] == email

    logout = client.post("/api/v1/auth/logout")
    assert logout.status_code == 200
    assert logout.json()["data"]["authenticated"] is False
    assert client.get("/api/v1/auth/me").json()["data"]["authenticated"] is False

    login = client.post(
        "/api/v1/auth/login", json={"email": email.upper(), "password": "correct-horse-battery"}
    )
    assert login.status_code == 200
    assert login.json()["data"]["user"]["email"] == email


def test_register_rejects_duplicate_and_weak_credentials(client: TestClient) -> None:
    email = unique_email()
    register(client, email)
    duplicate = client.post(
        "/api/v1/auth/register",
        json={"email": email, "password": "correct-horse-battery", "display_name": "Dup"},
    )
    assert duplicate.status_code == 409
    assert duplicate.json()["error"]["code"] == "email_in_use"

    weak = client.post(
        "/api/v1/auth/register",
        json={"email": unique_email(), "password": "short", "display_name": "Weak"},
    )
    assert weak.status_code == 422
    assert weak.json()["error"]["code"] == "invalid_password"

    bad_email = client.post(
        "/api/v1/auth/register",
        json={"email": "not-an-email", "password": "correct-horse-battery", "display_name": "X"},
    )
    assert bad_email.status_code == 422
    assert bad_email.json()["error"]["code"] == "invalid_email"

    too_long = "x" * 201
    echoed = client.post(
        "/api/v1/auth/register",
        json={"email": unique_email(), "password": too_long, "display_name": "Long"},
    )
    assert echoed.status_code == 422
    assert too_long not in echoed.text
    assert all("input" not in field for field in echoed.json()["error"]["fields"])


def test_login_failure_is_generic(client: TestClient) -> None:
    email = unique_email()
    register(client, email)
    client.post("/api/v1/auth/logout")
    response = client.post(
        "/api/v1/auth/login", json={"email": email, "password": "definitely-wrong-password"}
    )
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "invalid_credentials"


def test_password_is_stored_hashed(client: TestClient) -> None:
    email = unique_email()
    register(client, email)
    with SessionLocal() as db:
        from sqlalchemy import select

        user = db.execute(select(User).where(User.email == email)).scalar_one()
        assert user.password_hash.startswith("scrypt$")
        assert "correct-horse-battery" not in user.password_hash


def test_watchlists_require_auth_and_are_private(client: TestClient) -> None:
    anonymous = client.get("/api/v1/watchlists")
    assert anonymous.status_code == 401
    assert anonymous.json()["error"]["code"] == "unauthenticated"

    register(client, unique_email("owner"))
    listing = client.get("/api/v1/watchlists")
    assert listing.status_code == 200
    watchlists = listing.json()["data"]["watchlists"]
    assert len(watchlists) == 1
    assert watchlists[0]["is_default"] is True
    default_id = watchlists[0]["id"]

    updated = client.put(
        f"/api/v1/watchlists/{default_id}/items",
        json={"symbols": ["aapl", "MSFT", "AAPL", "bad symbol"]},
    )
    assert updated.status_code == 422  # one invalid symbol rejects the whole request
    assert updated.json()["error"]["code"] == "invalid_symbol"

    updated = client.put(
        f"/api/v1/watchlists/{default_id}/items",
        json={"symbols": ["aapl", "MSFT", "AAPL", "^GSPC"]},
    )
    assert updated.status_code == 200
    assert updated.json()["data"]["symbols"] == ["AAPL", "MSFT", "^GSPC"]

    # A second user must not see or modify the first user's watchlist.
    client.post("/api/v1/auth/logout")
    register(client, unique_email("intruder"))
    assert client.get(f"/api/v1/watchlists/{default_id}").status_code == 404
    assert client.put(f"/api/v1/watchlists/{default_id}/items", json={"symbols": ["TSLA"]}).status_code == 404
    assert client.delete(f"/api/v1/watchlists/{default_id}").status_code == 404

    own = client.get("/api/v1/watchlists").json()["data"]["watchlists"]
    assert own[0]["symbols"] == []
    assert client.delete(f"/api/v1/watchlists/{own[0]['id']}").status_code == 409


def test_workspace_crud_and_isolation(client: TestClient) -> None:
    assert client.get("/api/v1/workspaces").status_code == 401
    register(client, unique_email("ws"))
    created = client.post(
        "/api/v1/workspaces",
        json={"name": "Macro desk", "layout": {"symbol": "AAPL", "interval": "1d"}},
    )
    assert created.status_code == 201
    workspace = created.json()["data"]
    assert workspace["layout"]["symbol"] == "AAPL"

    updated = client.put(
        f"/api/v1/workspaces/{workspace['id']}",
        json={"layout": {"symbol": "BTC-USD", "range": "1mo"}},
    )
    assert updated.status_code == 200
    assert updated.json()["data"]["layout"]["symbol"] == "BTC-USD"

    too_large = client.put(f"/api/v1/workspaces/{workspace['id']}", json={"layout": {"blob": "x" * 70_000}})
    assert too_large.status_code == 422
    assert too_large.json()["error"]["code"] == "layout_too_large"

    client.post("/api/v1/auth/logout")
    register(client, unique_email("ws2"))
    assert client.get(f"/api/v1/workspaces/{workspace['id']}").status_code == 404
    assert client.put(f"/api/v1/workspaces/{workspace['id']}", json={"name": "x"}).status_code == 404
    assert client.delete(f"/api/v1/workspaces/{workspace['id']}").status_code == 404
