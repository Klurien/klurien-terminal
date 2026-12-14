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

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy.orm import Session  # noqa: E402

from app.db import SessionLocal, engine, run_migrations  # noqa: E402
from app.instruments_seed import seed_instruments  # noqa: E402
from app.main import app  # noqa: E402
from app.services.resilience import provider_circuit  # noqa: E402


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


@pytest.fixture()
def db_session() -> Iterator[Session]:
    with SessionLocal() as session:
        yield session


@pytest.fixture()
def client() -> Iterator[TestClient]:
    with TestClient(app) as test_client:
        yield test_client
