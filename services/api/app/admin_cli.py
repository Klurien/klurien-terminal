"""Administrative CLI for local operators.

Usage:
    python -m app.admin_cli promote user@example.com
    python -m app.admin_cli demote user@example.com
    python -m app.admin_cli prune-intraday --days 7
"""

from __future__ import annotations

import argparse

from sqlalchemy import select

from app.db import SessionLocal, init_database
from app.models import User
from app.services.admin_audit import record_admin_event
from app.services.retention import prune_intraday_bar_sets


def main() -> None:
    parser = argparse.ArgumentParser(description="Klurien operator commands.")
    parser.add_argument("action", choices=["promote", "demote", "prune-intraday"])
    parser.add_argument("email", nargs="?")
    parser.add_argument(
        "--days",
        type=int,
        default=7,
        help="Keep intraday bar sets newer than this many days (prune-intraday).",
    )
    args = parser.parse_args()

    if not init_database():
        raise SystemExit("Database is not reachable; check DATABASE_URL.")
    with SessionLocal() as session:
        if args.action == "prune-intraday":
            result = prune_intraday_bar_sets(session, older_than_days=args.days)
            print(
                f"Pruned {result['deleted']} intraday bar set(s) older than "
                f"{result['cutoff']} ({result['protected']} are kept)."
            )
            return
        if not args.email:
            raise SystemExit(f"{args.action} requires an email address.")
        user = session.execute(
            select(User).where(User.email == args.email.strip().lower())
        ).scalar_one_or_none()
        if user is None:
            raise SystemExit(f"No user with email {args.email!r}.")
        previous = user.role
        new_role = "admin" if args.action == "promote" else "member"
        if new_role != previous:
            user.role = new_role
            record_admin_event(
                session,
                action="user.role_changed",
                actor_email="cli",
                target=user,
                payload={"from": previous, "to": new_role, "source": "admin_cli"},
                request_id="",
            )
            session.commit()
        print(f"{user.email}: role={user.role}")


if __name__ == "__main__":
    main()
