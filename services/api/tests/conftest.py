"""Shared test configuration.

The test suite runs against the local `klurien_test` database so it never
touches development data. Environment variables are set before the app is
imported, because the SQLAlchemy engine binds the URL at import time.
"""

from __future__ import annotations

import os

os.environ["DATABASE_URL"] = os.environ.get("KLURIEN_TEST_DATABASE_URL", "postgresql+psycopg:///klurien_test")
os.environ["REDIS_URL"] = ""
# Alert evaluation hits live providers; service tests call it explicitly with
# stub quotes instead of running the background loop.
os.environ["ALERTS_ENABLED"] = "false"

from collections.abc import Iterator  # noqa: E402
from typing import Any  # noqa: E402

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy.orm import Session  # noqa: E402

from app.db import SessionLocal, engine, run_migrations  # noqa: E402
from app.instruments_seed import seed_instruments  # noqa: E402
from app.main import app  # noqa: E402
from app.services.resilience import provider_circuit  # noqa: E402


class CsrfTestClient(TestClient):
    """TestClient that behaves like the browser client.

    After login/register the API sets a readable CSRF companion cookie; the web
    client echoes it in X-CSRF-Token on state-changing requests. Tests that
    exercise missing/wrong CSRF set ``auto_csrf = False`` or pass an explicit
    header, and never get the token injected behind their back.
    """

    auto_csrf = True

    def request(self, method: str, url: Any, **kwargs: Any) -> Any:
        if self.auto_csrf and method.upper() in {"POST", "PUT", "PATCH", "DELETE"}:
            headers = dict(kwargs.get("headers") or {})
            if not any(str(key).lower() == "x-csrf-token" for key in headers):
                token = self.cookies.get("klurien_csrf")
                if token:
                    headers["X-CSRF-Token"] = token
                    kwargs["headers"] = headers
        return super().request(method, url, **kwargs)


@pytest.fixture(scope="session", autouse=True)
def prepared_database() -> Iterator[None]:
    run_migrations()
    with SessionLocal() as session:
        seed_instruments(session)
    yield
    engine.dispose()


@pytest.fixture(autouse=True)
def reset_provider_circuit() -> Iterator[None]:
    provider_circuit.reset()
    yield
    provider_circuit.reset()


def _clear_request_limiters() -> None:
    """Keep one test's request count from exhausting another test's budget."""
    from app.ratelimit import RateLimitMiddleware
    from app.services.auth import _auth_limiter

    _auth_limiter.clear()
    node = getattr(app, "middleware_stack", None)
    seen = 0
    while node is not None and seen < 50:
        if isinstance(node, RateLimitMiddleware):
            node.clear()
        node = getattr(node, "app", None)
        seen += 1


@pytest.fixture(autouse=True)
def reset_request_limiters() -> Iterator[None]:
    _clear_request_limiters()
    yield
    _clear_request_limiters()


@pytest.fixture()
def db_session() -> Iterator[Session]:
    with SessionLocal() as session:
        yield session


@pytest.fixture()
def client() -> Iterator[TestClient]:
    with CsrfTestClient(app) as test_client:
        yield test_client
