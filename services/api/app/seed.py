"""Seed the curated instrument catalog.

Usage: uv run python -m app.seed
"""

from app.db import SessionLocal, init_database
from app.instruments_seed import seed_instruments


def main() -> None:
    if not init_database():
        raise SystemExit("Database is not reachable; check DATABASE_URL.")
    with SessionLocal() as session:
        count = seed_instruments(session)
    print(f"Seeded {count} instruments.")


if __name__ == "__main__":
    main()
