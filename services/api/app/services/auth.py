"""Identity, sessions and authorization dependencies."""

from __future__ import annotations

import hmac
import re
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from urllib.parse import urlparse

from fastapi import Depends, HTTPException, Request, Response
from sqlalchemy import or_, select, update
from sqlalchemy.orm import Session

from app.config import settings
from app.db import get_db
from app.models import ApiKey, User, UserSession, Watchlist
from app.ratelimit import FixedWindowLimiter
from app.security import (
    hash_api_key,
    hash_password,
    hash_session_token,
    new_csrf_token,
    new_session_token,
    verify_password,
)

EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
SYMBOL_RE = re.compile(r"^[A-Z0-9^=._-]{1,32}$")
MIN_PASSWORD_LENGTH = 10
MAX_PASSWORD_LENGTH = 200
CSRF_HEADER = "X-CSRF-Token"
UNSAFE_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})

_auth_limiter = FixedWindowLimiter(settings.auth_attempt_limit, settings.auth_attempt_window_s)


def api_error(status_code: int, code: str, message: str) -> HTTPException:
    return HTTPException(
        status_code=status_code,
        detail={"error": {"code": code, "message": message}},
    )


def normalize_email(email: str) -> str:
    return email.strip().lower()


def validate_credentials(email: str, password: str) -> str:
    normalized = normalize_email(email)
    if not EMAIL_RE.match(normalized) or len(normalized) > 254:
        raise api_error(422, "invalid_email", "A valid email address is required.")
    if not (MIN_PASSWORD_LENGTH <= len(password) <= MAX_PASSWORD_LENGTH):
        raise api_error(
            422,
            "invalid_password",
            f"Password must be between {MIN_PASSWORD_LENGTH} and {MAX_PASSWORD_LENGTH} characters.",
        )
    return normalized


def validate_symbol(raw: str) -> str:
    symbol = (raw or "").strip().upper()
    if not SYMBOL_RE.match(symbol):
        raise api_error(422, "invalid_symbol", f"'{raw}' is not a valid instrument symbol.")
    return symbol


def throttle_key(request: Request, scope: str, identity: str = "") -> str:
    client = request.client.host if request.client else "unknown"
    return f"{scope}:{client}:{identity.lower()}"


def check_throttle(request: Request, scope: str, identity: str = "") -> str:
    key = throttle_key(request, scope, identity)
    retry_after = _auth_limiter.hit(key)
    if retry_after is not None:
        raise HTTPException(
            status_code=429,
            detail={
                "error": {
                    "code": "rate_limited",
                    "message": "Too many authentication attempts. Retry later.",
                    "retry_after_s": retry_after,
                }
            },
            headers={"Retry-After": str(retry_after)},
        )
    return key


def clear_throttle(key: str) -> None:
    _auth_limiter.reset(key)


def _cookie_secure() -> bool:
    return settings.env not in {"development", "test"}


def _set_csrf_cookie(response: Response, token: str, max_age: int) -> None:
    # Readable by the web client so it can echo the token in X-CSRF-Token.
    response.set_cookie(
        key=settings.csrf_cookie_name,
        value=token,
        max_age=max_age,
        httponly=False,
        secure=_cookie_secure(),
        samesite="lax",
        path="/",
    )


def is_trusted_origin(request: Request, origin: str) -> bool:
    """Allow same-host origins and explicitly configured CORS origins."""
    value = origin.strip()
    if not value or value.lower() == "null":
        return False
    parsed = urlparse(value)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        return False
    allowed = {item.rstrip("/").lower() for item in settings.cors_origin_list}
    if value.rstrip("/").lower() in allowed:
        return True
    host = (request.headers.get("host") or "").strip().lower()
    return bool(host) and parsed.netloc.lower() == host


def assert_trusted_origin(request: Request) -> None:
    """Reject browser requests carrying an untrusted Origin header.

    Non-browser clients (curl, tests) omit Origin and are unaffected; browsers
    always send Origin on cross-site unsafe requests.
    """
    origin = request.headers.get("origin")
    if origin and not is_trusted_origin(request, origin):
        raise api_error(
            403,
            "csrf_origin_rejected",
            "This request origin is not allowed for state-changing actions.",
        )


def verify_session_csrf(request: Request, session: UserSession) -> None:
    """Require the session-bound CSRF token on cookie-authenticated writes."""
    candidate = (request.headers.get(CSRF_HEADER) or "").strip()
    stored = session.csrf_token or ""
    if not candidate or not stored or not hmac.compare_digest(candidate, stored):
        raise api_error(
            403,
            "csrf_failed",
            "A valid CSRF token for this session is required. Refresh and retry.",
        )


def ensure_csrf_token(
    db: Session,
    session: UserSession,
    request: Request,
    response: Response,
) -> str:
    """Return the session's CSRF token, provisioning or reissuing its cookie.

    Safe requests call this so a cleared cookie or a session created before
    CSRF existed self-heals on the next read. A conditional UPDATE guarantees
    concurrent first requests converge on one persisted token.
    """
    if not session.csrf_token:
        candidate = new_csrf_token()
        updated = db.execute(
            update(UserSession)
            .where(UserSession.id == session.id, UserSession.csrf_token.is_(None))
            .values(csrf_token=candidate)
            .returning(UserSession.csrf_token)
        ).first()
        token = updated[0] if updated is not None else None
        if token is None:
            token = db.execute(
                select(UserSession.csrf_token).where(UserSession.id == session.id)
            ).scalar_one_or_none()
        session.csrf_token = token or candidate
        db.commit()
    cookie = request.cookies.get(settings.csrf_cookie_name)
    if cookie != session.csrf_token and session.csrf_token:
        _set_csrf_cookie(response, session.csrf_token, settings.session_ttl_hours * 3600)
    return session.csrf_token or ""


def start_session(db: Session, user: User, request: Request, response: Response) -> tuple[str, datetime]:
    token = new_session_token()
    csrf_token = new_csrf_token()
    expires_at = datetime.now(UTC) + timedelta(hours=settings.session_ttl_hours)
    db.add(
        UserSession(
            user_id=user.id,
            token_hash=hash_session_token(token),
            expires_at=expires_at,
            user_agent=(request.headers.get("User-Agent") or "")[:400] or None,
            csrf_token=csrf_token,
        )
    )
    db.commit()
    max_age = settings.session_ttl_hours * 3600
    response.set_cookie(
        key=settings.session_cookie_name,
        value=token,
        max_age=max_age,
        httponly=True,
        secure=_cookie_secure(),
        samesite="lax",
        path="/",
    )
    _set_csrf_cookie(response, csrf_token, max_age)
    return token, expires_at


def end_session(db: Session, token: str | None, response: Response) -> None:
    if token:
        session = db.execute(
            select(UserSession).where(UserSession.token_hash == hash_session_token(token))
        ).scalar_one_or_none()
        if session is not None and session.revoked_at is None:
            session.revoked_at = datetime.now(UTC)
            db.commit()
    response.delete_cookie(settings.session_cookie_name, path="/")
    response.delete_cookie(settings.csrf_cookie_name, path="/")


def request_token(request: Request) -> str | None:
    cookie = request.cookies.get(settings.session_cookie_name)
    if cookie:
        return cookie
    header = request.headers.get("Authorization", "")
    if header.lower().startswith("bearer "):
        return header[7:].strip() or None
    return None


@dataclass(frozen=True)
class AuthContext:
    user: User
    method: str  # session | api_key
    scopes: tuple[str, ...]


def _user_from_api_key(db: Session, token: str) -> tuple[User, tuple[str, ...]] | None:
    # token_urlsafe may itself contain underscores, so only split the prefix.
    parts = token.split("_", 2)
    if len(parts) != 3 or parts[0] != "klk":
        return None
    now = datetime.now(UTC)
    candidates = (
        db.execute(
            select(ApiKey).where(
                ApiKey.prefix == parts[1],
                ApiKey.revoked_at.is_(None),
                or_(ApiKey.expires_at.is_(None), ApiKey.expires_at > now),
            )
        )
        .scalars()
        .all()
    )
    digest = hash_api_key(token)
    for api_key in candidates:
        if not hmac.compare_digest(digest, api_key.key_hash):
            continue
        user = db.get(User, api_key.user_id)
        if user is None or not user.is_active:
            return None
        if api_key.last_used_at is None or api_key.last_used_at < now - timedelta(minutes=5):
            api_key.last_used_at = now
            db.commit()
        return user, tuple(api_key.scopes)
    return None


def get_optional_context(
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
) -> AuthContext | None:
    token = request_token(request)
    if not token:
        return None

    if token.startswith("klk_"):
        resolved = _user_from_api_key(db, token)
        if resolved is None:
            return None
        user, scopes = resolved
        return AuthContext(user=user, method="api_key", scopes=scopes)

    session = db.execute(
        select(UserSession).where(
            UserSession.token_hash == hash_session_token(token),
            UserSession.revoked_at.is_(None),
            UserSession.expires_at > datetime.now(UTC),
        )
    ).scalar_one_or_none()
    if session is None:
        return None
    user = db.get(User, session.user_id)
    if user is None or not user.is_active:
        return None
    if request.method.upper() in UNSAFE_METHODS:
        assert_trusted_origin(request)
        verify_session_csrf(request, session)
    else:
        ensure_csrf_token(db, session, request, response)
    # Avoid a write on every request; refresh at most once every five minutes.
    now = datetime.now(UTC)
    if session.last_seen_at < now - timedelta(minutes=5):
        session.last_seen_at = now
        db.commit()
    return AuthContext(user=user, method="session", scopes=("read", "write", "admin"))


def get_optional_user(context: AuthContext | None = Depends(get_optional_context)) -> User | None:
    return context.user if context is not None else None


def get_current_user(user: User | None = Depends(get_optional_user)) -> User:
    if user is None:
        raise api_error(401, "unauthenticated", "Sign in to access this resource.")
    return user


def get_auth_context(context: AuthContext | None = Depends(get_optional_context)) -> AuthContext:
    if context is None:
        raise api_error(401, "unauthenticated", "Sign in to access this resource.")
    return context


def get_write_user(context: AuthContext = Depends(get_auth_context)) -> User:
    if context.method != "session" and "write" not in context.scopes:
        raise api_error(403, "insufficient_scope", "This API key is read-only.")
    return context.user


def get_session_user(context: AuthContext = Depends(get_auth_context)) -> User:
    """Require an interactive signed-in session, never an API key.

    Wallet linking and transaction authorization depend on a present human
    approving something in a wallet; long-lived API keys are not acceptable
    for these actions.
    """
    if context.method != "session":
        raise api_error(
            403,
            "session_required",
            "This action requires an interactive signed-in session, not an API key.",
        )
    return context.user


def get_admin_user(context: AuthContext = Depends(get_auth_context)) -> User:
    if context.user.role != "admin":
        raise api_error(403, "forbidden", "Administrator role required.")
    if context.method != "session":
        raise api_error(
            403,
            "insufficient_scope",
            "Administrator actions require a signed-in session, not an API key.",
        )
    return context.user


def ensure_default_watchlist(db: Session, user: User) -> Watchlist:
    watchlist = db.execute(
        select(Watchlist).where(Watchlist.user_id == user.id, Watchlist.is_default.is_(True))
    ).scalar_one_or_none()
    if watchlist is None:
        watchlist = Watchlist(user_id=user.id, name="Default", is_default=True)
        db.add(watchlist)
        db.commit()
        db.refresh(watchlist)
    return watchlist


def authenticate(db: Session, email: str, password: str) -> User:
    user = db.execute(select(User).where(User.email == email)).scalar_one_or_none()
    # Always perform a hash comparison to keep the failure path timing closer
    # to the success path (user enumeration resistance).
    stored = user.password_hash if user is not None else _DUMMY_HASH
    valid = verify_password(password, stored)
    if user is None or not valid or not user.is_active:
        raise api_error(401, "invalid_credentials", "Email or password is incorrect.")
    return user


# Never a real credential: only used to equalize failed-login timing.
_DUMMY_HASH = hash_password("klurien-dummy-password")
