"""Administrative CLI for local operators.

Usage:
    python -m app.admin_cli promote user@example.com
    python -m app.admin_cli demote user@example.com
"""

from __future__ import annotations

import argparse

from sqlalchemy import select

from app.db import SessionLocal, init_database
from app.models import User


def main() -> None:
    parser = argparse.ArgumentParser(description="Manage Klurien user roles.")
    parser.add_argument("action", choices=["promote", "demote"])
    parser.add_argument("email")
    args = parser.parse_args()

    if not init_database():
        raise SystemExit("Database is not reachable; check DATABASE_URL.")
    with SessionLocal() as session:
        user = session.execute(
            select(User).where(User.email == args.email.strip().lower())
        ).scalar_one_or_none()
        if user is None:
            raise SystemExit(f"No user with email {args.email!r}.")
        user.role = "admin" if args.action == "promote" else "member"
        session.commit()
        print(f"{user.email}: role={user.role}")


if __name__ == "__main__":
    main()
