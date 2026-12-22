"""Execution routes: capability declaration, order intents, account reads and reconciliation."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime

from fastapi import APIRouter, Depends, Query
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import settings
from app.db import get_db
from app.models import User, WalletLink
from app.schemas import (
    ExecutionEnvelope,
    OrderIntentCreate,
    OrderIntentSubmission,
    VenueCancelSubmission,
)
from app.services.auth import api_error, get_session_user
from app.services.execution.adapters import get_adapter as resolve_adapter
from app.services.execution.contracts import VenueAdapterError
from app.services.execution.guard import (
    MAINNET_REVIEW_GATES,
    active_mainnet_authorization,
    assert_execution_allowed,
    execution_capabilities,
)
from app.services.execution.intents import (
    RECONCILABLE_STATUSES,
    cancel_order_intent,
    create_order_intent,
    get_order_intent,
    intent_out,
    list_intent_events,
    list_order_intents,
    reconcile_intent,
    record_submission,
    record_venue_cancel,
)
from app.services.provenance import iso_utc

router = APIRouter(prefix="/execution", tags=["execution"])


def _meta(**extra: object) -> dict:
    meta = {
        "served_at": iso_utc(datetime.now(UTC)),
        "custody": "non_custodial",
        "server_can_sign": False,
    }
    meta.update(extra)
    return meta


def _network(value: str) -> str:
    if value not in {"testnet", "mainnet"}:
        raise api_error(422, "unsupported_network", f"Network '{value}' is not supported.")
    return value


@router.get(
    "/capabilities",
    response_model=ExecutionEnvelope,
    summary="Declared execution capabilities and network authorization model",
)
def capabilities() -> dict:
    return {
        "data": execution_capabilities(),
        "meta": _meta(
            note=(
                "Only implemented paths are reported as enabled. Mainnet requires an explicit "
                "per-user owner authorization; testnet uses mock funds."
            )
        ),
    }


@router.get(
    "/mainnet-authorization",
    response_model=ExecutionEnvelope,
    summary="Read the signed-in user's mainnet execution authorization",
)
def mainnet_authorization(
    user: User = Depends(get_session_user),
    db: Session = Depends(get_db),
) -> dict:
    authorization = active_mainnet_authorization(db, user)
    return {
        "data": {
            "authorized": authorization is not None,
            "authorization": (
                {
                    "id": str(authorization.id),
                    "scope": authorization.scope,
                    "acknowledged_gates": authorization.acknowledged_gates,
                    "note": authorization.note,
                    "authorized_at": iso_utc(authorization.authorized_at),
                }
                if authorization is not None
                else None
            ),
            "deployment_enabled": bool(settings.execution_mainnet_enabled),
            "gates": [dict(gate) for gate in MAINNET_REVIEW_GATES],
            "limits": {
                "mainnet_max_notional_usd": settings.execution_mainnet_max_notional_usd,
                "intent_ttl_s": settings.execution_intent_ttl_s,
            },
        },
        "meta": _meta(note="Authorization is required before any mainnet order intent is accepted."),
    }


@router.get(
    "/venues/hyperliquid/{network}/mid",
    response_model=ExecutionEnvelope,
    summary="Read a Hyperliquid public mid for a symbol (reference only)",
)
def hyperliquid_mid(
    network: str,
    symbol: str = Query(min_length=1, max_length=32),
) -> dict:
    network = _network(network)
    # Public market reads are not execution, but a disabled testnet deployment
    # should not keep serving testnet trading references.
    if network == "testnet":
        assert_execution_allowed("hyperliquid", "testnet")
    adapter = resolve_adapter("hyperliquid", network)
    try:
        quote = adapter.mid(symbol)
    except VenueAdapterError as exc:
        raise api_error(exc.status_code, exc.code, exc.message) from exc
    return {
        "data": {
            "venue": "hyperliquid",
            "network": network,
            "symbol": symbol,
            "asset": quote.asset,
            "mid": quote.mid,
            "source": f"Hyperliquid {network} {quote.source}",
            "retrieved_at": iso_utc(quote.retrieved_at),
            "funds": "mock" if network == "testnet" else "real",
        },
        "meta": _meta(
            venue="hyperliquid",
            network=network,
            reference_only=True,
            note=(
                "Public mid used only as a ticket reference. Order limits are explicit and "
                "signed by the user's wallet."
            ),
        ),
    }


@router.get(
    "/account",
    response_model=ExecutionEnvelope,
    summary="Read the signed-in owner's venue account, orders and fills",
)
def account_state(
    wallet_link_id: str,
    network: str = Query(default="mainnet"),
    user: User = Depends(get_session_user),
    db: Session = Depends(get_db),
) -> dict:
    network = _network(network)
    try:
        link_id = uuid.UUID(wallet_link_id)
    except (ValueError, AttributeError) as exc:
        raise api_error(404, "wallet_not_found", "Wallet link not found.") from exc
    link = db.execute(
        select(WalletLink).where(
            WalletLink.id == link_id,
            WalletLink.user_id == user.id,
            WalletLink.revoked_at.is_(None),
        )
    ).scalar_one_or_none()
    if link is None:
        raise api_error(404, "wallet_not_found", "Wallet link not found.")
    if network == "testnet" and not settings.execution_testnet_enabled:
        raise api_error(403, "testnet_execution_disabled", "Testnet execution is disabled.")

    adapter = resolve_adapter("hyperliquid", network)
    try:
        perps = adapter.account_state(link.address)
        spot = adapter.spot_state(link.address)
        orders = adapter.open_orders(link.address)
        fills = adapter.user_fills(link.address)
        try:
            funding = adapter.user_funding(link.address)
        except VenueAdapterError:
            # Funding history is an enrichment; a venue hiccup here must not
            # hide positions, orders or fills from the account owner.
            funding = {
                "network": network,
                "address": link.address,
                "entries": [],
                "unavailable": True,
                "source": 'POST /info {type: "userFunding"}',
            }
        try:
            performance = adapter.portfolio(link.address)
        except VenueAdapterError:
            performance = {
                "network": network,
                "address": link.address,
                "portfolio": [],
                "unavailable": True,
                "source": 'POST /info {type: "portfolio"}',
            }
        # Annotate each open order with its perpetual asset index so the
        # browser can build a wallet-signed cancel for it. The venue's
        # openOrders record carries the coin name, not the index.
        for order in orders["orders"]:
            coin = order.get("coin")
            if not isinstance(coin, str):
                order["asset_index"] = None
                continue
            try:
                order["asset_index"] = adapter.perp_asset(coin).asset.index
            except VenueAdapterError:
                order["asset_index"] = None
    except VenueAdapterError as exc:
        raise api_error(exc.status_code, exc.code, exc.message) from exc
    return {
        "data": {
            "wallet": {"link_id": str(link.id), "address": link.address},
            "network": network,
            "perps": perps,
            "spot": spot,
            "open_orders": orders,
            "fills": fills,
            "funding": funding,
            "performance": performance,
        },
        "meta": _meta(
            venue="hyperliquid",
            network=network,
            note="Read-only account intelligence from the venue's public info endpoint.",
        ),
    }


@router.post(
    "/order-intents",
    response_model=ExecutionEnvelope,
    status_code=201,
    summary="Preview and create a risk-checked order intent",
)
def create_intent(
    payload: OrderIntentCreate,
    user: User = Depends(get_session_user),
    db: Session = Depends(get_db),
) -> dict:
    # Guard before adapter resolution so an unauthorized mainnet request can
    # never reach an upstream venue call.
    assert_execution_allowed(payload.venue, payload.network, db=db, user=user)
    adapter = resolve_adapter(payload.venue, payload.network)
    intent = create_order_intent(
        db,
        user,
        adapter=adapter,
        venue=payload.venue,
        network=payload.network,
        wallet_link_id=payload.wallet_link_id,
        symbol=payload.symbol,
        side=payload.side,
        order_type=payload.order_type,
        time_in_force=payload.time_in_force,
        size=payload.size,
        notional_usd=payload.notional_usd,
        limit_price=payload.limit_price,
        reduce_only=payload.reduce_only,
        leverage=payload.leverage,
        client_order_id=payload.client_order_id,
        trigger_kind=payload.trigger_kind,
        trigger_px=payload.trigger_px,
    )
    events = list_intent_events(db, intent.id)
    return {
        "data": {"intent": intent_out(intent, events)},
        "meta": _meta(
            status=intent.status,
            note=(
                "Risk-checked intent only. Signing and submission happen in the user's browser "
                "wallet; Klurien cannot sign or relay orders."
            ),
        ),
    }


@router.get(
    "/order-intents",
    response_model=ExecutionEnvelope,
    summary="List the signed-in user's recent order intents",
)
def list_intents(
    limit: int = Query(default=25, ge=1, le=100),
    user: User = Depends(get_session_user),
    db: Session = Depends(get_db),
) -> dict:
    intents = list_order_intents(db, user, limit=limit)
    return {
        "data": {"intents": [intent_out(intent) for intent in intents]},
        "meta": _meta(count=len(intents), limit=limit),
    }


@router.get(
    "/order-intents/{intent_id}",
    response_model=ExecutionEnvelope,
    summary="Fetch a single order intent with its audit events",
)
def get_intent(
    intent_id: str,
    user: User = Depends(get_session_user),
    db: Session = Depends(get_db),
) -> dict:
    intent = get_order_intent(db, user, intent_id)
    events = list_intent_events(db, intent.id)
    return {
        "data": {"intent": intent_out(intent, events)},
        "meta": _meta(status=intent.status),
    }


@router.post(
    "/order-intents/{intent_id}/submission",
    response_model=ExecutionEnvelope,
    summary="Record a browser wallet's venue submission result and reconcile",
)
def submit_intent_result(
    intent_id: str,
    payload: OrderIntentSubmission,
    user: User = Depends(get_session_user),
    db: Session = Depends(get_db),
) -> dict:
    # Peek without expiring here; record_submission owns the locked lifecycle
    # transition and reports intent_expired explicitly.
    intent = get_order_intent(db, user, intent_id, expire=False)
    assert_execution_allowed(intent.venue, intent.network, db=db, user=user)
    adapter = resolve_adapter(intent.venue, intent.network)
    updated = record_submission(
        db,
        user,
        intent_id,
        outcome=payload.outcome,
        venue_response=payload.venue_response,
        adapter=adapter,
    )
    events = list_intent_events(db, updated.id)
    return {
        "data": {"intent": intent_out(updated, events)},
        "meta": _meta(
            status=updated.status,
            provenance=(
                "submission result reported by the browser wallet path and reconciled against "
                "the venue info endpoint when available"
            ),
        ),
    }


@router.post(
    "/order-intents/{intent_id}/cancel",
    response_model=ExecutionEnvelope,
    summary="Cancel an unsigned order intent before wallet signing",
)
def cancel_intent(
    intent_id: str,
    user: User = Depends(get_session_user),
    db: Session = Depends(get_db),
) -> dict:
    intent = cancel_order_intent(db, user, intent_id)
    events = list_intent_events(db, intent.id)
    return {
        "data": {"intent": intent_out(intent, events)},
        "meta": _meta(
            status=intent.status,
            note="Only the unsigned intent is cancelled. No onchain action occurs.",
        ),
    }


@router.post(
    "/order-intents/{intent_id}/venue-cancel",
    response_model=ExecutionEnvelope,
    summary="Record a wallet-signed venue order cancellation and reconcile it",
)
def venue_cancel_intent(
    intent_id: str,
    payload: VenueCancelSubmission,
    user: User = Depends(get_session_user),
    db: Session = Depends(get_db),
) -> dict:
    intent = get_order_intent(db, user, intent_id)
    assert_execution_allowed(intent.venue, intent.network, db=db, user=user)
    adapter = resolve_adapter(intent.venue, intent.network)
    updated = record_venue_cancel(
        db,
        user,
        intent_id,
        outcome=payload.outcome,
        venue_response=payload.venue_response,
        adapter=adapter,
    )
    events = list_intent_events(db, updated.id)
    return {
        "data": {"intent": intent_out(updated, events)},
        "meta": _meta(
            status=updated.status,
            cancel_status=updated.cancel_status,
            note=(
                "The cancel action is signed and submitted by the browser wallet. "
                "The server records the reported outcome and reconciles by cloid."
            ),
        ),
    }


@router.post(
    "/order-intents/{intent_id}/reconcile",
    response_model=ExecutionEnvelope,
    summary="Reconcile a reported submission against venue public order status",
)
def reconcile_intent_status(
    intent_id: str,
    user: User = Depends(get_session_user),
    db: Session = Depends(get_db),
) -> dict:
    intent = get_order_intent(db, user, intent_id)
    assert_execution_allowed(intent.venue, intent.network, db=db, user=user)
    if intent.status not in RECONCILABLE_STATUSES:
        raise api_error(
            409,
            "intent_not_submitted",
            f"Intent is '{intent.status}' and has no accepted submission to reconcile.",
        )
    adapter = resolve_adapter(intent.venue, intent.network)
    updated = reconcile_intent(db, user, intent_id, adapter=adapter, _intent=intent)
    events = list_intent_events(db, updated.id)
    return {
        "data": {"intent": intent_out(updated, events)},
        "meta": _meta(
            status=updated.status,
            reconciliation=(updated.reconciliation or {}).get("status", "unknown"),
        ),
    }
