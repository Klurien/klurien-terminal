"""Wallet connectivity: address ownership proof and persistent wallet links.

This module is not login and not transaction authorization. It links a public
EVM address to an already-authenticated Klurien user after the user signs a
single-use message in their wallet. No signature, seed phrase or private key is
stored; only the challenge text/hash and public link metadata are kept.
"""

from __future__ import annotations

import hashlib
import re
import secrets
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from eth_account import Account
from eth_account.messages import encode_defunct
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.config import settings
from app.models import User, WalletLink, WalletLinkChallenge, WalletLinkEvent
from app.services.auth import api_error
from app.services.provenance import iso_utc

ADDRESS_RE = re.compile(r"^0x[a-fA-F0-9]{40}$")
SIGNATURE_RE = re.compile(r"^0x[a-fA-F0-9]{130}$")
MAX_ACTIVE_CHALLENGES = 8

LINK_STATEMENT = (
    "Link this wallet to Klurien Terminal. This signature proves you control the address "
    "and does not authorize any transaction, transfer, or order."
)


def normalize_address(raw: str) -> str:
    address = (raw or "").strip()
    if not ADDRESS_RE.match(address):
        raise api_error(422, "invalid_address", "Enter a valid 0x-prefixed EVM address.")
    return address.lower()


def _event(
    db: Session,
    user_id: uuid.UUID,
    event_type: str,
    payload: dict[str, Any],
    wallet_link_id: uuid.UUID | None = None,
) -> None:
    db.add(
        WalletLinkEvent(
            wallet_link_id=wallet_link_id,
            user_id=user_id,
            event_type=event_type,
            payload=payload,
        )
    )


def build_link_message(
    *,
    domain: str,
    uri: str,
    address: str,
    chain_id: int,
    nonce: str,
    issued_at: datetime,
    expires_at: datetime,
) -> str:
    """Build an EIP-4361-style message; signed with EIP-191 personal_sign."""
    return (
        f"{domain} wants you to sign in with your Ethereum account:\n"
        f"{address}\n\n"
        f"{LINK_STATEMENT}\n\n"
        f"URI: {uri}\n"
        f"Version: 1\n"
        f"Chain ID: {chain_id}\n"
        f"Nonce: {nonce}\n"
        f"Issued At: {iso_utc(issued_at)}\n"
        f"Expiration Time: {iso_utc(expires_at)}"
    )


def wallet_out(link: WalletLink) -> dict[str, Any]:
    meta = link.metadata_ if isinstance(link.metadata_, dict) else {}
    return {
        "id": str(link.id),
        "address": link.address,
        "chain_id": link.chain_id,
        "label": link.label,
        "source": link.source,
        "verified_at": iso_utc(link.verified_at),
        "revoked_at": iso_utc(link.revoked_at),
        "created_at": iso_utc(link.created_at),
        "verification": {
            "method": "EIP-191 personal_sign (EOA ECDSA recovery)",
            "message_hash": meta.get("message_hash"),
            "custody": "self",
            "private_key_stored": False,
            "signature_stored": False,
        },
    }


def create_wallet_challenge(
    db: Session,
    user: User,
    *,
    address: str,
    chain_id: int,
    domain: str,
    uri: str,
) -> dict[str, Any]:
    normalized = normalize_address(address)
    now = datetime.now(UTC)

    active = db.execute(
        select(func.count())
        .select_from(WalletLinkChallenge)
        .where(
            WalletLinkChallenge.user_id == user.id,
            WalletLinkChallenge.consumed_at.is_(None),
            WalletLinkChallenge.expires_at > now,
        )
    ).scalar_one()
    if active >= MAX_ACTIVE_CHALLENGES:
        raise api_error(
            429,
            "too_many_wallet_challenges",
            "Too many active wallet challenges. Complete or wait for existing challenges to expire.",
        )

    expires_at = now + timedelta(seconds=settings.wallet_challenge_ttl_s)
    nonce = secrets.token_hex(16)
    message = build_link_message(
        domain=domain,
        uri=uri,
        address=normalized,
        chain_id=chain_id,
        nonce=nonce,
        issued_at=now,
        expires_at=expires_at,
    )
    challenge = WalletLinkChallenge(
        user_id=user.id,
        address=normalized,
        chain_id=chain_id,
        nonce=nonce,
        message=message,
        expires_at=expires_at,
    )
    db.add(challenge)
    db.flush()
    _event(
        db,
        user.id,
        "challenge_created",
        {
            "challenge_id": str(challenge.id),
            "address": normalized,
            "chain_id": chain_id,
            "expires_at": iso_utc(expires_at),
        },
    )
    db.commit()
    db.refresh(challenge)

    return {
        "challenge_id": str(challenge.id),
        "address": challenge.address,
        "chain_id": challenge.chain_id,
        "nonce": challenge.nonce,
        "message": challenge.message,
        "issued_at": iso_utc(now),
        "expires_at": iso_utc(challenge.expires_at),
        "signing": {
            "standard": "EIP-4361-style message",
            "method": "personal_sign (EIP-191)",
            "verification": "EOA ECDSA address recovery",
            "smart_contract_wallets": "not_yet_supported (EIP-1271 verification pending)",
        },
        "disclosure": (
            "Ownership proof only. Signing this message does not authorize any transaction, "
            "transfer or order and costs no gas."
        ),
    }


def verify_wallet_link(
    db: Session,
    user: User,
    *,
    challenge_id: str,
    address: str,
    signature: str,
    label: str | None = None,
) -> WalletLink:
    try:
        identifier = uuid.UUID(challenge_id)
    except ValueError as exc:
        raise api_error(404, "challenge_not_found", "Wallet challenge not found.") from exc

    challenge = db.execute(
        select(WalletLinkChallenge)
        .where(
            WalletLinkChallenge.id == identifier,
            WalletLinkChallenge.user_id == user.id,
        )
        .with_for_update()
    ).scalar_one_or_none()
    if challenge is None:
        raise api_error(404, "challenge_not_found", "Wallet challenge not found.")

    normalized = normalize_address(address)
    if normalized != challenge.address:
        raise api_error(422, "address_mismatch", "Address does not match the challenge.")
    now = datetime.now(UTC)
    if challenge.consumed_at is not None:
        raise api_error(409, "challenge_used", "This wallet challenge was already used.")
    expires_at = challenge.expires_at
    if expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=UTC)
    if expires_at <= now:
        raise api_error(409, "challenge_expired", "This wallet challenge has expired. Request a new one.")

    sig = (signature or "").strip()
    if not SIGNATURE_RE.match(sig):
        raise api_error(422, "invalid_signature", "Signature must be a 0x-prefixed 65-byte hex string.")
    try:
        recovered = Account.recover_message(encode_defunct(text=challenge.message), signature=sig)
    except Exception as exc:  # noqa: BLE001 - malformed signatures must be a client error
        raise api_error(422, "invalid_signature", "Signature could not be verified.") from exc
    if recovered.lower() != challenge.address:
        raise api_error(
            422,
            "signature_mismatch",
            "Signature does not match the challenged wallet address.",
        )

    existing = db.execute(
        select(WalletLink).where(
            WalletLink.address == challenge.address,
            WalletLink.revoked_at.is_(None),
        )
    ).scalar_one_or_none()
    if existing is not None and existing.user_id != user.id:
        raise api_error(
            409,
            "wallet_already_linked",
            "This wallet address is already linked to another account.",
        )

    cleaned_label = (label or "").strip()[:60] or None
    message_hash = hashlib.sha256(challenge.message.encode("utf-8")).hexdigest()
    challenge.consumed_at = now

    if existing is not None:
        existing.chain_id = challenge.chain_id
        if cleaned_label is not None:
            existing.label = cleaned_label
        existing.metadata_ = {
            **(existing.metadata_ if isinstance(existing.metadata_, dict) else {}),
            "verification": "eip191_personal_sign",
            "message_hash": message_hash,
        }
        _event(
            db,
            user.id,
            "link_reverified",
            {"address": normalized, "chain_id": challenge.chain_id, "message_hash": message_hash},
            wallet_link_id=existing.id,
        )
        try:
            db.commit()
        except IntegrityError as exc:
            db.rollback()
            raise api_error(
                409,
                "wallet_already_linked",
                "This wallet address is already linked to another account.",
            ) from exc
        db.refresh(existing)
        return existing

    link = WalletLink(
        user_id=user.id,
        address=normalized,
        chain_id=challenge.chain_id,
        label=cleaned_label,
        source="browser_wallet",
        verified_at=now,
        metadata_={
            "verification": "eip191_personal_sign",
            "message_hash": message_hash,
        },
    )
    db.add(link)
    db.flush()
    _event(
        db,
        user.id,
        "link_verified",
        {"address": normalized, "chain_id": challenge.chain_id, "message_hash": message_hash},
        wallet_link_id=link.id,
    )
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise api_error(
            409,
            "wallet_already_linked",
            "This wallet address is already linked to another account.",
        ) from exc
    db.refresh(link)
    return link


def list_wallet_links(db: Session, user: User, *, include_revoked: bool = False) -> list[WalletLink]:
    statement = select(WalletLink).where(WalletLink.user_id == user.id)
    if not include_revoked:
        statement = statement.where(WalletLink.revoked_at.is_(None))
    return list(db.execute(statement.order_by(WalletLink.created_at.desc())).scalars().all())


def revoke_wallet_link(db: Session, user: User, link_id: str) -> WalletLink:
    try:
        identifier = uuid.UUID(link_id)
    except ValueError as exc:
        raise api_error(404, "wallet_not_found", "Wallet link not found.") from exc
    link = db.execute(
        select(WalletLink).where(WalletLink.id == identifier, WalletLink.user_id == user.id)
    ).scalar_one_or_none()
    if link is None:
        raise api_error(404, "wallet_not_found", "Wallet link not found.")
    if link.revoked_at is not None:
        return link
    link.revoked_at = datetime.now(UTC)
    _event(
        db,
        user.id,
        "link_revoked",
        {"address": link.address},
        wallet_link_id=link.id,
    )
    db.commit()
    db.refresh(link)
    return link
