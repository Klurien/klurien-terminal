from __future__ import annotations

from fastapi.testclient import TestClient
from sqlalchemy import select

from app.db import SessionLocal
from app.main import app
from app.models import ApiKey, User
from tests.conftest import CsrfTestClient
from tests.test_identity import register, unique_email


def set_role(email: str, role: str) -> None:
    with SessionLocal() as db:
        user = db.execute(select(User).where(User.email == email)).scalar_one()
        user.role = role
        db.commit()


def test_api_key_scopes_and_revocation(client: TestClient) -> None:
    email = unique_email("keys")
    register(client, email)

    read_key = client.post("/api/v1/api-keys", json={"name": "read key", "scopes": ["read"]})
    assert read_key.status_code == 201, read_key.text
    read_secret = read_key.json()["data"]["secret"]
    read_id = read_key.json()["data"]["api_key"]["id"]
    assert read_secret.startswith("klk_")
    assert read_secret not in str(read_key.json()["data"]["api_key"])

    write_key = client.post("/api/v1/api-keys", json={"name": "write key", "scopes": ["write"]})
    assert write_key.status_code == 201
    write_secret = write_key.json()["data"]["secret"]

    listing = client.get("/api/v1/api-keys").json()
    assert len(listing["data"]["api_keys"]) == 2
    assert all("secret" not in key for key in listing["data"]["api_keys"])

    with SessionLocal() as db:
        stored = db.execute(select(ApiKey)).scalars().all()
        assert stored
        assert all(key.key_hash != read_secret for key in stored)

    # Act as an API client: no cookie, only the bearer key.
    client.cookies.clear()
    read_headers = {"Authorization": f"Bearer {read_secret}"}
    write_headers = {"Authorization": f"Bearer {write_secret}"}

    me = client.get("/api/v1/auth/me", headers=read_headers)
    assert me.status_code == 200
    assert me.json()["data"]["authenticated"] is True

    watchlists = client.get("/api/v1/watchlists", headers=read_headers)
    assert watchlists.status_code == 200
    watchlist_id = watchlists.json()["data"]["watchlists"][0]["id"]

    blocked = client.put(
        f"/api/v1/watchlists/{watchlist_id}/items",
        json={"symbols": ["AAPL"]},
        headers=read_headers,
    )
    assert blocked.status_code == 403
    assert blocked.json()["error"]["code"] == "insufficient_scope"

    allowed = client.put(
        f"/api/v1/watchlists/{watchlist_id}/items",
        json={"symbols": ["AAPL"]},
        headers=write_headers,
    )
    assert allowed.status_code == 200

    # Key management is session-only: neither a read nor a write key can
    # mint or revoke credentials (a leaked write key must not persist itself).
    assert client.delete(f"/api/v1/api-keys/{read_id}", headers=read_headers).status_code == 403
    write_revoke = client.delete(f"/api/v1/api-keys/{read_id}", headers=write_headers)
    assert write_revoke.status_code == 403
    assert write_revoke.json()["error"]["code"] == "session_required"
    minted = client.post("/api/v1/api-keys", json={"name": "from write key"}, headers=write_headers)
    assert minted.status_code == 403
    assert minted.json()["error"]["code"] == "session_required"

    login = client.post("/api/v1/auth/login", json={"email": email, "password": "correct-horse-battery"})
    assert login.status_code == 200, login.text
    revoked = client.delete(f"/api/v1/api-keys/{read_id}")
    assert revoked.status_code == 200
    client.cookies.clear()
    assert client.get("/api/v1/watchlists", headers=read_headers).status_code == 401


def test_api_key_requires_auth(client: TestClient) -> None:
    assert client.get("/api/v1/api-keys").status_code == 401
    assert client.post("/api/v1/api-keys", json={"name": "x"}).status_code == 401


def test_admin_center_requires_role_and_protects_self(client: TestClient) -> None:
    admin_email = unique_email("admin")
    register(client, admin_email)
    admin_id = client.get("/api/v1/auth/me").json()["data"]["user"]["id"]
    assert client.get("/api/v1/admin/overview").status_code == 403

    set_role(admin_email, "admin")
    assert client.get("/api/v1/auth/me").json()["data"]["user"]["role"] == "admin"

    overview = client.get("/api/v1/admin/overview")
    assert overview.status_code == 200
    body = overview.json()["data"]
    assert body["users"]["total"] >= 1
    assert body["users"]["admins"] >= 1
    assert "provider_fetches_24h" in body["market_data"]
    assert body["database_size_bytes"] > 0

    users = client.get("/api/v1/admin/users")
    assert users.status_code == 200
    assert any(user["email"] == admin_email for user in users.json()["data"]["users"])

    fetches = client.get("/api/v1/admin/fetches?limit=5")
    assert fetches.status_code == 200
    assert len(fetches.json()["data"]["fetches"]) <= 5

    # Self-demotion and self-deactivation are refused.
    assert client.patch(f"/api/v1/admin/users/{admin_id}", json={"role": "member"}).status_code == 409
    assert client.patch(f"/api/v1/admin/users/{admin_id}", json={"is_active": False}).status_code == 409

    # Promote another user through a second, independent session.
    with CsrfTestClient(app) as member_client:
        member_email = unique_email("member")
        register(member_client, member_email)
        member_id = member_client.get("/api/v1/auth/me").json()["data"]["user"]["id"]
        assert member_client.get("/api/v1/admin/overview").status_code == 403

        promoted = client.patch(f"/api/v1/admin/users/{member_id}", json={"role": "admin"})
        assert promoted.status_code == 200
        assert promoted.json()["data"]["user"]["role"] == "admin"
        assert member_client.get("/api/v1/admin/overview").status_code == 200

    # Even an admin's read-only API key cannot mutate users. Admin writes are
    # session-only because API-key scopes have no admin capability.
    admin_key = client.post("/api/v1/api-keys", json={"name": "admin read key", "scopes": ["read"]})
    assert admin_key.status_code == 201
    admin_secret = admin_key.json()["data"]["secret"]
    client.cookies.clear()
    blocked = client.patch(
        f"/api/v1/admin/users/{member_id}",
        json={"role": "member"},
        headers={"Authorization": f"Bearer {admin_secret}"},
    )
    assert blocked.status_code == 403
    assert blocked.json()["error"]["code"] == "insufficient_scope"
