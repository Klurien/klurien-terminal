from __future__ import annotations

import sys

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select, text
from sqlalchemy.exc import DBAPIError

from app import admin_cli
from app.db import SessionLocal
from app.main import app
from app.models import AdminAuditEvent, User, UserSession
from app.services.admin_audit import record_admin_event
from tests.conftest import CsrfTestClient
from tests.test_identity import register, unique_email


def _set_role(email: str, role: str) -> None:
    with SessionLocal() as db:
        user = db.execute(select(User).where(User.email == email)).scalar_one()
        user.role = role
        db.commit()


def _csrf_token(client: TestClient) -> str:
    token = client.cookies.get("klurien_csrf")
    assert token
    return token


def _latest_session(user_id: str) -> UserSession:
    with SessionLocal() as db:
        session = (
            db.execute(
                select(UserSession)
                .where(UserSession.user_id == user_id, UserSession.revoked_at.is_(None))
                .order_by(UserSession.created_at.desc())
            )
            .scalars()
            .first()
        )
        assert session is not None
        return session


def test_session_and_csrf_cookies_have_distinct_attributes(client: TestClient) -> None:
    response = client.post(
        "/api/v1/auth/register",
        json={
            "email": unique_email("cookies"),
            "password": "correct-horse-battery",
            "display_name": "Cookie Tester",
        },
    )
    assert response.status_code == 201, response.text
    cookies = response.headers.get_list("set-cookie")
    session_cookie = next(cookie for cookie in cookies if cookie.startswith("klurien_session="))
    csrf_cookie = next(cookie for cookie in cookies if cookie.startswith("klurien_csrf="))
    assert "httponly" in session_cookie.lower()
    assert "samesite=lax" in session_cookie.lower()
    assert "httponly" not in csrf_cookie.lower()
    assert "samesite=lax" in csrf_cookie.lower()
    raw_csrf = csrf_cookie.split(";", 1)[0].split("=", 1)[1]
    assert len(raw_csrf) >= 32
    assert raw_csrf == _csrf_token(client)
    assert client.get("/api/v1/auth/me").json()["data"]["authenticated"] is True


def test_csrf_token_is_required_and_session_bound(client: TestClient) -> None:
    email = unique_email("csrf")
    register(client, email)
    token = _csrf_token(client)
    client.auto_csrf = False

    missing = client.post("/api/v1/workspaces", json={"name": "No token", "layout": {}})
    assert missing.status_code == 403
    assert missing.json()["error"]["code"] == "csrf_failed"

    wrong = client.post(
        "/api/v1/workspaces",
        json={"name": "Wrong token", "layout": {}},
        headers={"X-CSRF-Token": "not-the-token"},
    )
    assert wrong.status_code == 403
    assert wrong.json()["error"]["code"] == "csrf_failed"
    assert client.get("/api/v1/workspaces").json()["data"]["workspaces"] == []

    with CsrfTestClient(app) as other:
        register(other, unique_email("csrf-other"))
        other_token = _csrf_token(other)
    assert other_token != token
    cross_session = client.post(
        "/api/v1/workspaces",
        json={"name": "Borrowed token", "layout": {}},
        headers={"X-CSRF-Token": other_token},
    )
    assert cross_session.status_code == 403
    assert cross_session.json()["error"]["code"] == "csrf_failed"

    created = client.post(
        "/api/v1/workspaces",
        json={"name": "Valid token", "layout": {}},
        headers={"X-CSRF-Token": token},
    )
    assert created.status_code == 201, created.text
    assert len(client.get("/api/v1/workspaces").json()["data"]["workspaces"]) == 1

    # The CSRF token is not a credential on its own.
    client.cookies.clear()
    anonymous = client.post(
        "/api/v1/workspaces",
        json={"name": "No session", "layout": {}},
        headers={"Cookie": f"klurien_csrf={token}", "X-CSRF-Token": token},
    )
    assert anonymous.status_code == 401
    assert anonymous.json()["error"]["code"] == "unauthenticated"


def test_untrusted_origins_are_rejected_for_auth_and_session_writes(client: TestClient) -> None:
    email = unique_email("origin")
    register(client, email)
    token = _csrf_token(client)
    client.auto_csrf = False

    for origin in ("https://evil.example", "null"):
        blocked = client.post(
            "/api/v1/workspaces",
            json={"name": "Cross origin", "layout": {}},
            headers={"Origin": origin, "X-CSRF-Token": token},
        )
        assert blocked.status_code == 403
        assert blocked.json()["error"]["code"] == "csrf_origin_rejected"

    allowed = client.post(
        "/api/v1/workspaces",
        json={"name": "Same origin", "layout": {}},
        headers={"Origin": "http://testserver", "X-CSRF-Token": token},
    )
    assert allowed.status_code == 201, allowed.text

    hostile_login = client.post(
        "/api/v1/auth/login",
        json={"email": email, "password": "correct-horse-battery"},
        headers={"Origin": "https://evil.example"},
    )
    assert hostile_login.status_code == 403
    assert hostile_login.json()["error"]["code"] == "csrf_origin_rejected"

    hostile_register = client.post(
        "/api/v1/auth/register",
        json={
            "email": unique_email("origin-hostile"),
            "password": "correct-horse-battery",
            "display_name": "Hostile",
        },
        headers={"Origin": "https://evil.example"},
    )
    assert hostile_register.status_code == 403
    assert hostile_register.json()["error"]["code"] == "csrf_origin_rejected"


def test_logout_requires_csrf_and_revokes_session(client: TestClient) -> None:
    email = unique_email("logout")
    register(client, email)
    token = _csrf_token(client)
    client.auto_csrf = False

    blocked = client.post("/api/v1/auth/logout")
    assert blocked.status_code == 403
    assert blocked.json()["error"]["code"] == "csrf_failed"
    assert client.get("/api/v1/auth/me").json()["data"]["authenticated"] is True

    logout = client.post("/api/v1/auth/logout", headers={"X-CSRF-Token": token})
    assert logout.status_code == 200
    assert logout.json()["data"]["authenticated"] is False
    assert client.cookies.get("klurien_csrf") is None
    assert client.get("/api/v1/auth/me").json()["data"]["authenticated"] is False


def test_legacy_or_stale_csrf_cookie_self_heals_on_safe_request(client: TestClient) -> None:
    email = unique_email("legacy")
    register(client, email)
    old_token = _csrf_token(client)
    user_id = client.get("/api/v1/auth/me").json()["data"]["user"]["id"]
    session = _latest_session(user_id)
    session_id = session.id
    with SessionLocal() as db:
        row = db.get(UserSession, session_id)
        assert row is not None
        row.csrf_token = None
        db.commit()

    # A session issued before CSRF existed cannot write until a safe request
    # provisions the token and reissues the companion cookie.
    blocked = client.post("/api/v1/workspaces", json={"name": "Before heal", "layout": {}})
    assert blocked.status_code == 403
    assert blocked.json()["error"]["code"] == "csrf_failed"

    me = client.get("/api/v1/auth/me")
    assert me.status_code == 200
    assert me.json()["data"]["authenticated"] is True
    fresh_token = _csrf_token(client)
    assert fresh_token != old_token
    with SessionLocal() as db:
        row = db.get(UserSession, session_id)
        assert row is not None
        assert row.csrf_token == fresh_token

    created = client.post("/api/v1/workspaces", json={"name": "After heal", "layout": {}})
    assert created.status_code == 201, created.text


def test_api_keys_remain_bearer_without_csrf(client: TestClient) -> None:
    register(client, unique_email("apikey"))
    key_response = client.post("/api/v1/api-keys", json={"name": "writer", "scopes": ["write"]})
    assert key_response.status_code == 201
    secret = key_response.json()["data"]["secret"]
    client.cookies.clear()
    client.auto_csrf = False

    created = client.post(
        "/api/v1/workspaces",
        json={"name": "API key workspace", "layout": {}},
        headers={"Authorization": f"Bearer {secret}"},
    )
    assert created.status_code == 201, created.text


def test_admin_mutations_are_audited_and_filterable(client: TestClient) -> None:
    admin_email = unique_email("audit-admin")
    register(client, admin_email)
    admin_id = client.get("/api/v1/auth/me").json()["data"]["user"]["id"]
    _set_role(admin_email, "admin")

    with CsrfTestClient(app) as member_client:
        member_email = unique_email("audit-member")
        register(member_client, member_email)
        member_id = member_client.get("/api/v1/auth/me").json()["data"]["user"]["id"]

        # Non-admins and API keys cannot read the audit trail.
        assert member_client.get("/api/v1/admin/audit").status_code == 403
        reader = client.post("/api/v1/api-keys", json={"name": "audit reader", "scopes": ["read"]})
        assert reader.status_code == 201
        reader_secret = reader.json()["data"]["secret"]
        with CsrfTestClient(app) as api_client:
            api_client.cookies.clear()
            key_blocked = api_client.get(
                "/api/v1/admin/audit", headers={"Authorization": f"Bearer {reader_secret}"}
            )
            assert key_blocked.status_code == 403
            assert key_blocked.json()["error"]["code"] == "insufficient_scope"

        before = client.get("/api/v1/admin/audit", params={"target_user_id": member_id})
        assert before.status_code == 200
        assert before.json()["meta"]["total"] == 0
        assert before.json()["meta"]["append_only"] is True

        overview_before = client.get("/api/v1/admin/overview").json()["data"]["audit"]["events"]
        promoted = client.patch(
            f"/api/v1/admin/users/{member_id}",
            json={"role": "admin"},
            headers={"X-Request-ID": "audit-role-1"},
        )
        assert promoted.status_code == 200
        assert promoted.json()["data"]["user"]["role"] == "admin"
        overview_after = client.get("/api/v1/admin/overview").json()["data"]["audit"]["events"]
        assert overview_after == overview_before + 1

        disabled = client.patch(
            f"/api/v1/admin/users/{member_id}",
            json={"is_active": False},
            headers={"X-Request-ID": "audit-status-1"},
        )
        assert disabled.status_code == 200
        assert disabled.json()["data"]["user"]["is_active"] is False

        noop = client.patch(
            f"/api/v1/admin/users/{member_id}",
            json={"is_active": False, "role": "admin"},
            headers={"X-Request-ID": "audit-noop"},
        )
        assert noop.status_code == 200
        assert noop.json()["meta"]["changed"] is False
        assert member_client.get("/api/v1/auth/me").json()["data"]["authenticated"] is False

    audit = client.get("/api/v1/admin/audit", params={"target_user_id": member_id})
    assert audit.status_code == 200
    assert audit.json()["meta"]["total"] == 2
    events = audit.json()["data"]["events"]
    assert [event["action"] for event in events] == ["user.status_changed", "user.role_changed"]
    status_event, role_event = events
    assert role_event["actor_email"] == admin_email
    assert role_event["actor_user_id"] == admin_id
    assert role_event["target_email"] == member_email
    assert role_event["target_user_id"] == member_id
    assert role_event["payload"] == {"from": "member", "to": "admin"}
    assert role_event["request_id"] == "audit-role-1"
    assert role_event["created_at"]
    assert status_event["actor_email"] == admin_email
    assert status_event["payload"] == {"from": True, "to": False}
    assert status_event["request_id"] == "audit-status-1"

    filtered = client.get(
        "/api/v1/admin/audit",
        params={"target_user_id": member_id, "action": "user.role_changed"},
    )
    assert filtered.status_code == 200
    assert filtered.json()["meta"]["total"] == 1
    assert filtered.json()["data"]["events"][0]["action"] == "user.role_changed"

    invalid = client.get("/api/v1/admin/audit", params={"target_user_id": "not-a-uuid"})
    assert invalid.status_code == 422
    assert invalid.json()["error"]["code"] == "invalid_target_user_id"


def test_admin_audit_table_rejects_update_delete_and_truncate(client: TestClient) -> None:
    register(client, unique_email("audit-db"))
    with SessionLocal() as db:
        event = record_admin_event(
            db,
            action="probe.append_only",
            actor_email="probe@example.test",
            payload={"n": 1},
        )
        db.commit()
        db.refresh(event)
        event_id = event.id
        assert event.request_id is None

    for statement in (
        "UPDATE admin_audit_events SET action = 'tampered' WHERE id = :id",
        "DELETE FROM admin_audit_events WHERE id = :id",
        "TRUNCATE admin_audit_events",
    ):
        with SessionLocal() as db:
            with pytest.raises(DBAPIError) as excinfo:
                if ":id" in statement:
                    db.execute(text(statement), {"id": event_id})
                else:
                    db.execute(text(statement))
                db.commit()
            assert "append-only" in str(excinfo.value).lower()
            db.rollback()

    with SessionLocal() as db:
        stored = db.get(AdminAuditEvent, event_id)
        assert stored is not None
        assert stored.action == "probe.append_only"
        assert stored.payload == {"n": 1}


def test_admin_cli_role_change_records_audit_event(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    email = unique_email("audit-cli")
    register(client, email)
    monkeypatch.setattr(admin_cli, "init_database", lambda: True)

    monkeypatch.setattr(sys, "argv", ["admin_cli", "promote", email])
    admin_cli.main()
    assert f"{email}: role=admin" in capsys.readouterr().out

    monkeypatch.setattr(sys, "argv", ["admin_cli", "demote", email])
    admin_cli.main()
    assert f"{email}: role=member" in capsys.readouterr().out

    with SessionLocal() as db:
        user = db.execute(select(User).where(User.email == email)).scalar_one()
        assert user.role == "member"
        events = (
            db.execute(
                select(AdminAuditEvent)
                .where(
                    AdminAuditEvent.target_user_id == user.id,
                    AdminAuditEvent.action == "user.role_changed",
                )
                .order_by(AdminAuditEvent.id.desc())
            )
            .scalars()
            .all()
        )
        assert len(events) == 2
        assert events[0].payload == {"from": "admin", "to": "member", "source": "admin_cli"}
        assert events[1].payload == {"from": "member", "to": "admin", "source": "admin_cli"}
        assert all(event.actor_email == "cli" and event.request_id is None for event in events)
        assert all(event.actor_user_id is None for event in events)
