from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, Depends
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.db import get_db
from app.models import ApiKey, User
from app.schemas import ApiKeyCreate, ApiKeysEnvelope
from app.security import new_api_key
from app.services.auth import api_error, get_current_user, get_session_user
from app.services.provenance import iso_utc

router = APIRouter(prefix="/api-keys", tags=["api-keys"])

MAX_ACTIVE_KEYS = 10


def _out(api_key: ApiKey) -> dict:
    return {
        "id": str(api_key.id),
        "name": api_key.name,
        "prefix": api_key.prefix,
        "scopes": list(api_key.scopes),
        "created_at": iso_utc(api_key.created_at) or "",
        "last_used_at": iso_utc(api_key.last_used_at),
        "expires_at": iso_utc(api_key.expires_at),
    }


@router.get("", response_model=ApiKeysEnvelope, summary="List active API keys")
def list_api_keys(user: User = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    keys = (
        db.execute(
            select(ApiKey)
            .where(ApiKey.user_id == user.id, ApiKey.revoked_at.is_(None))
            .order_by(ApiKey.created_at.desc())
        )
        .scalars()
        .all()
    )
    return {
        "data": {"api_keys": [_out(key) for key in keys]},
        "meta": {
            "count": len(keys),
            "note": "Only prefixes are listed; the secret is shown once at creation.",
            "served_at": iso_utc(datetime.now(UTC)),
        },
    }


@router.post("", response_model=ApiKeysEnvelope, status_code=201, summary="Create an API key")
def create_api_key(
    payload: ApiKeyCreate,
    user: User = Depends(get_session_user),
    db: Session = Depends(get_db),
) -> dict:
    active = db.execute(
        select(func.count()).select_from(ApiKey).where(ApiKey.user_id == user.id, ApiKey.revoked_at.is_(None))
    ).scalar_one()
    if active >= MAX_ACTIVE_KEYS:
        raise api_error(409, "api_key_limit", f"At most {MAX_ACTIVE_KEYS} active keys are allowed.")

    scopes = list(dict.fromkeys(payload.scopes or ["read"]))
    if not scopes:
        raise api_error(422, "invalid_scopes", "At least one scope is required.")

    raw, prefix, digest = new_api_key()
    expires_at = (
        datetime.now(UTC) + timedelta(days=payload.expires_in_days) if payload.expires_in_days else None
    )
    api_key = ApiKey(
        user_id=user.id,
        name=payload.name.strip(),
        prefix=prefix,
        key_hash=digest,
        scopes=scopes,
        expires_at=expires_at,
    )
    db.add(api_key)
    db.commit()
    db.refresh(api_key)
    return {
        "data": {"api_key": _out(api_key), "secret": raw},
        "meta": {
            "shown_once": True,
            "usage": "Send as: Authorization: Bearer <secret>",
            "served_at": iso_utc(datetime.now(UTC)),
        },
    }


@router.delete("/{key_id}", response_model=ApiKeysEnvelope, summary="Revoke an API key")
def revoke_api_key(
    key_id: str,
    user: User = Depends(get_session_user),
    db: Session = Depends(get_db),
) -> dict:
    try:
        identifier = uuid.UUID(key_id)
    except ValueError as exc:
        raise api_error(404, "api_key_not_found", "API key not found.") from exc
    api_key = db.execute(
        select(ApiKey).where(ApiKey.id == identifier, ApiKey.user_id == user.id)
    ).scalar_one_or_none()
    if api_key is None:
        raise api_error(404, "api_key_not_found", "API key not found.")
    api_key.revoked_at = datetime.now(UTC)
    db.commit()
    remaining = (
        db.execute(
            select(ApiKey)
            .where(ApiKey.user_id == user.id, ApiKey.revoked_at.is_(None))
            .order_by(ApiKey.created_at.desc())
        )
        .scalars()
        .all()
    )
    return {
        "data": {"api_keys": [_out(key) for key in remaining]},
        "meta": {"count": len(remaining), "served_at": iso_utc(datetime.now(UTC))},
    }
