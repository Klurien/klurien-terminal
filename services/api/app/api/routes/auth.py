from __future__ import annotations

from datetime import UTC, datetime

from fastapi import APIRouter, Depends, Request, Response
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import settings
from app.db import get_db
from app.models import User
from app.schemas import AuthEnvelope, LoginRequest, RegisterRequest
from app.security import hash_password
from app.services.auth import (
    AuthContext,
    api_error,
    assert_trusted_origin,
    authenticate,
    check_throttle,
    clear_throttle,
    end_session,
    ensure_default_watchlist,
    get_optional_context,
    get_optional_user,
    normalize_email,
    request_token,
    start_session,
    validate_credentials,
)
from app.services.provenance import iso_utc

router = APIRouter(prefix="/auth", tags=["auth"])


def user_payload(user: User) -> dict[str, str]:
    return {
        "id": str(user.id),
        "email": user.email,
        "display_name": user.display_name,
        "role": user.role,
        "created_at": iso_utc(user.created_at) or "",
    }


def auth_envelope(authenticated: bool, user: User | None = None, expires_at: datetime | None = None) -> dict:
    now = datetime.now(UTC)
    return {
        "data": {
            "authenticated": authenticated,
            "user": user_payload(user) if user else None,
            "session_expires_at": iso_utc(expires_at),
        },
        "meta": {
            "cookie_session": True,
            "served_at": iso_utc(now),
        },
    }


@router.post(
    "/register",
    response_model=AuthEnvelope,
    status_code=201,
    summary="Create an account and start a session",
)
def register(
    payload: RegisterRequest,
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
) -> dict:
    if not settings.allow_open_registration:
        raise api_error(403, "registration_disabled", "Account registration is disabled.")
    assert_trusted_origin(request)
    key = check_throttle(request, "register", payload.email)
    email = validate_credentials(payload.email, payload.password)
    display_name = payload.display_name.strip()
    if not display_name:
        raise api_error(422, "invalid_display_name", "Display name is required.")
    if db.execute(select(User).where(User.email == email)).scalar_one_or_none() is not None:
        raise api_error(409, "email_in_use", "An account with this email already exists.")

    user = User(
        email=email,
        display_name=display_name,
        password_hash=hash_password(payload.password),
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    ensure_default_watchlist(db, user)
    _, expires_at = start_session(db, user, request, response)
    clear_throttle(key)
    return auth_envelope(True, user, expires_at)


@router.post("/login", response_model=AuthEnvelope, summary="Sign in and start a session")
def login(
    payload: LoginRequest,
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
) -> dict:
    assert_trusted_origin(request)
    email = normalize_email(payload.email)
    key = check_throttle(request, "login", email)
    user = authenticate(db, email, payload.password)
    clear_throttle(key)
    _, expires_at = start_session(db, user, request, response)
    return auth_envelope(True, user, expires_at)


@router.post("/logout", response_model=AuthEnvelope, summary="Revoke the current session")
def logout(
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
    _: AuthContext | None = Depends(get_optional_context),
) -> dict:
    assert_trusted_origin(request)
    end_session(db, request_token(request), response)
    return auth_envelope(False)


@router.get("/me", response_model=AuthEnvelope, summary="Current session identity")
def me(
    user: User | None = Depends(get_optional_user),
) -> dict:
    return auth_envelope(user is not None, user)
