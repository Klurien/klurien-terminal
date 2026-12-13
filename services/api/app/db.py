from __future__ import annotations

import logging
import time
from pathlib import Path

import psycopg
from sqlalchemy import create_engine, text
from sqlalchemy.orm import Session, sessionmaker

from app.config import settings

logger = logging.getLogger(__name__)

MIGRATIONS_DIR = Path(__file__).resolve().parent.parent / "migrations"
_SCHEMA_LOCK_ID = 7_270_012

engine = create_engine(
    settings.database_url,
    pool_pre_ping=True,
    pool_size=settings.db_pool_size,
    max_overflow=settings.db_max_overflow,
    connect_args={"connect_timeout": 5},
)
SessionLocal = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)

_db_ready = False
_db_error: str | None = None


def _psycopg_dsn() -> str:
    return settings.database_url.replace("postgresql+psycopg://", "postgresql://", 1)


def run_migrations() -> None:
    """Forward-only, advisory-locked SQL migrations tracked in schema_migrations."""
    with psycopg.connect(_psycopg_dsn(), autocommit=True) as conn:
        conn.execute("SELECT pg_advisory_lock(%s)", (_SCHEMA_LOCK_ID,))
        try:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS schema_migrations (
                    version    text PRIMARY KEY,
                    applied_at timestamptz NOT NULL DEFAULT now()
                )
                """
            )
            applied = {row[0] for row in conn.execute("SELECT version FROM schema_migrations")}
            for path in sorted(MIGRATIONS_DIR.glob("*.sql")):
                if path.stem in applied:
                    continue
                logger.info("Applying migration %s", path.name)
                with conn.transaction():
                    conn.execute(path.read_text(encoding="utf-8"))
                    conn.execute(
                        "INSERT INTO schema_migrations (version) VALUES (%s)",
                        (path.stem,),
                    )
        finally:
            conn.execute("SELECT pg_advisory_unlock(%s)", (_SCHEMA_LOCK_ID,))


def init_database() -> bool:
    """Connect and migrate. Failure is reported, never hidden."""
    global _db_ready, _db_error
    try:
        run_migrations()
        _db_ready = True
        _db_error = None
        logger.info("Database ready")
        return True
    except Exception as exc:  # noqa: BLE001 - the reason must reach /health
        _db_ready = False
        _db_error = f"{type(exc).__name__}: {exc}"
        logger.error("Database unavailable: %s", _db_error)
        return False


def database_health() -> dict[str, object]:
    started = time.perf_counter()
    try:
        with engine.connect() as conn:
            conn.execute(text("SELECT 1"))
        return {
            "status": "ok",
            "latency_ms": round((time.perf_counter() - started) * 1000, 1),
        }
    except Exception as exc:  # noqa: BLE001
        return {
            "status": "error",
            "latency_ms": round((time.perf_counter() - started) * 1000, 1),
            "detail": f"{type(exc).__name__}: {exc}",
        }


def get_db() -> Session:
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
