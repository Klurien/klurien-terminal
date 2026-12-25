"""Fiat-to-crypto on-ramp routes: provider availability and checkout sessions.

The provider's secret key stays on the server. Only single-use hosted checkout
URLs are returned to the signed-in browser; no payment details, funds or wallet
keys pass through Klurien.
"""

from __future__ import annotations

import time
from collections import defaultdict, deque
from threading import Lock

from fastapi import APIRouter, Depends

from app.config import settings
from app.models import User
from app.schemas import OnrampSessionCreate, WalletEnvelope
from app.services.auth import api_error, get_session_user
from app.services.onramp import create_onramp_session, meta, onramp_config

router = APIRouter(prefix="/onramp", tags=["onramp"])

_throttle_lock = Lock()
_session_attempts: dict[str, deque[float]] = defaultdict(deque)


def _check_session_throttle(user_id: str) -> None:
    """Cap checkout-link creation per signed-in user (process-local defense)."""
    now = time.monotonic()
    with _throttle_lock:
        attempts = _session_attempts[user_id]
        cutoff = now - 60.0
        while attempts and attempts[0] <= cutoff:
            attempts.popleft()
        if len(attempts) >= settings.onramp_sessions_per_minute:
            raise api_error(
                429,
                "onramp_rate_limited",
                "Too many checkout links requested. Wait a minute and try again.",
            )
        attempts.append(now)


def _clear_onramp_throttle() -> None:
    """Test hook: reset the per-user checkout throttle."""
    with _throttle_lock:
        _session_attempts.clear()


@router.get(
    "/config",
    response_model=WalletEnvelope,
    summary="On-ramp provider availability, supported networks and assets",
)
def config() -> dict:
    return {
        "data": onramp_config(),
        "meta": meta(
            note=(
                "Read-only status. No provider secret is returned. Card and bank purchases "
                "are only enabled when a server-side CDP Secret API Key is configured and "
                "the user is signed in."
            )
        ),
    }


@router.post(
    "/sessions",
    response_model=WalletEnvelope,
    status_code=201,
    summary="Create a single-use Coinbase Onramp checkout URL for a wallet address",
)
def create_session(
    payload: OnrampSessionCreate,
    user: User = Depends(get_session_user),
) -> dict:
    _check_session_throttle(str(user.id))
    session = create_onramp_session(payload.address, payload.network, payload.asset)
    return {
        "data": session,
        "meta": meta(
            requires="signed-in interactive session",
            single_use=True,
            disclosure=(
                "Coinbase Onramp is a third-party hosted checkout. Klurien does not receive "
                "your card details, hold funds or hold wallet keys; crypto is delivered "
                "on-chain by Coinbase to the address you supplied."
            ),
        ),
    }
