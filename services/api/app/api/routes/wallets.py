"""Wallet connectivity routes: ownership challenges and verified wallet links."""

from __future__ import annotations

from datetime import UTC, datetime
from urllib.parse import urlparse

from fastapi import APIRouter, Depends, Request
from sqlalchemy.orm import Session

from app.config import settings
from app.db import get_db
from app.models import User
from app.schemas import WalletChallengeRequest, WalletEnvelope, WalletLinkCreate
from app.services.auth import get_session_user
from app.services.execution.wallets import (
    create_wallet_challenge,
    list_wallet_links,
    revoke_wallet_link,
    verify_wallet_link,
    wallet_out,
)
from app.services.provenance import iso_utc

router = APIRouter(prefix="/wallets", tags=["wallets"])


def _request_origin(request: Request) -> tuple[str, str]:
    host = request.headers.get("host")
    origin = request.headers.get("origin")
    if origin:
        parsed = urlparse(origin)
        if parsed.scheme in {"http", "https"} and parsed.netloc:
            # Only reflect an origin the API already trusts: configured CORS
            # origins or the same host serving this request.
            same_host = bool(host) and parsed.netloc.lower() == host.lower()
            if origin in set(settings.cors_origin_list) or same_host:
                return parsed.netloc, origin
    if host:
        scheme = "https" if settings.env not in {"development", "test"} else "http"
        return host, f"{scheme}://{host}"
    for configured in settings.cors_origin_list:
        parsed = urlparse(configured)
        if parsed.scheme in {"http", "https"} and parsed.netloc:
            return parsed.netloc, f"{parsed.scheme}://{parsed.netloc}"
    return "klurien-terminal.local", "https://klurien-terminal.local"


def _meta(**extra: object) -> dict:
    meta = {
        "served_at": iso_utc(datetime.now(UTC)),
        "custody": "non_custodial",
        "private_keys_stored": False,
        "signatures_stored": False,
        "session_only": True,
    }
    meta.update(extra)
    return meta


@router.post(
    "/challenges",
    response_model=WalletEnvelope,
    status_code=201,
    summary="Create a single-use wallet ownership challenge",
)
def create_challenge(
    payload: WalletChallengeRequest,
    request: Request,
    user: User = Depends(get_session_user),
    db: Session = Depends(get_db),
) -> dict:
    domain, uri = _request_origin(request)
    challenge = create_wallet_challenge(
        db,
        user,
        address=payload.address,
        chain_id=payload.chain_id,
        domain=domain,
        uri=uri,
    )
    return {
        "data": {"challenge": challenge},
        "meta": _meta(
            requires="wallet personal_sign over the exact returned message",
            expires_in_s=settings.wallet_challenge_ttl_s,
        ),
    }


@router.post(
    "",
    response_model=WalletEnvelope,
    status_code=201,
    summary="Verify a wallet signature and link the public address",
)
def create_wallet_link(
    payload: WalletLinkCreate,
    user: User = Depends(get_session_user),
    db: Session = Depends(get_db),
) -> dict:
    link = verify_wallet_link(
        db,
        user,
        challenge_id=payload.challenge_id,
        address=payload.address,
        signature=payload.signature,
        label=payload.label,
    )
    return {
        "data": {"wallet": wallet_out(link)},
        "meta": _meta(
            verified=True,
            disclosure=(
                "Public address linked after ownership proof. This does not authorize trading "
                "and does not give Klurien access to funds or keys."
            ),
        ),
    }


@router.get(
    "",
    response_model=WalletEnvelope,
    summary="List active wallet links for the signed-in user",
)
def list_wallets(
    include_revoked: bool = False,
    user: User = Depends(get_session_user),
    db: Session = Depends(get_db),
) -> dict:
    links = list_wallet_links(db, user, include_revoked=include_revoked)
    return {
        "data": {"wallets": [wallet_out(link) for link in links]},
        "meta": _meta(count=len(links), include_revoked=include_revoked),
    }


@router.delete(
    "/{wallet_id}",
    response_model=WalletEnvelope,
    summary="Revoke a wallet link",
)
def delete_wallet_link(
    wallet_id: str,
    user: User = Depends(get_session_user),
    db: Session = Depends(get_db),
) -> dict:
    link = revoke_wallet_link(db, user, wallet_id)
    return {
        "data": {"wallet": wallet_out(link)},
        "meta": _meta(
            revoked=True,
            note="Revocation stops future order intents from using this link. Existing signed "
            "venue orders are unaffected and must be managed at the venue.",
        ),
    }
