"""Execution routes: capability declaration, testnet order intents and reconciliation."""

from __future__ import annotations

from datetime import UTC, datetime

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.db import get_db
from app.models import User
from app.schemas import ExecutionEnvelope, OrderIntentCreate, OrderIntentSubmission
from app.services.auth import api_error, get_session_user
from app.services.execution.adapters import get_adapter as resolve_adapter
from app.services.execution.contracts import VenueAdapterError
from app.services.execution.guard import assert_execution_allowed, execution_capabilities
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


@router.get(
    "/capabilities",
    response_model=ExecutionEnvelope,
    summary="Declared execution capabilities and mainnet lock status",
)
def capabilities() -> dict:
    return {
        "data": execution_capabilities(),
        "meta": _meta(
            note=(
                "Only implemented paths are reported as enabled. Mainnet real-money execution "
                "is locked in code pending review gates; testnet uses mock funds."
            )
        ),
    }


@router.get(
    "/venues/hyperliquid/testnet/mid",
    response_model=ExecutionEnvelope,
    summary="Read the Hyperliquid testnet public mid for a symbol (reference only)",
)
def hyperliquid_testnet_mid(symbol: str = Query(min_length=1, max_length=32)) -> dict:
    # Respect the testnet kill switch for public venue reads too.
    assert_execution_allowed("hyperliquid", "testnet")
    adapter = resolve_adapter("hyperliquid", "testnet")
    try:
        quote = adapter.testnet_mid(symbol)
    except VenueAdapterError as exc:
        raise api_error(exc.status_code, exc.code, exc.message) from exc
    return {
        "data": {
            "venue": "hyperliquid",
            "network": "testnet",
            "symbol": symbol,
            "asset": quote.asset,
            "mid": quote.mid,
            "source": f"Hyperliquid testnet {quote.source}",
            "retrieved_at": iso_utc(quote.retrieved_at),
            "funds": "mock",
        },
        "meta": _meta(
            venue="hyperliquid",
            network="testnet",
            reference_only=True,
            note=(
                "Public testnet mid used only as a ticket reference. Testnet books can diverge "
                "from real markets; order limits are explicit and signed by the user's wallet."
            ),
        ),
    }


@router.post(
    "/order-intents",
    response_model=ExecutionEnvelope,
    status_code=201,
    summary="Preview and create a risk-checked testnet order intent",
)
def create_intent(
    payload: OrderIntentCreate,
    user: User = Depends(get_session_user),
    db: Session = Depends(get_db),
) -> dict:
    # Guard before adapter resolution so mainnet can never reach an upstream.
    assert_execution_allowed(payload.venue, payload.network)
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
    assert_execution_allowed(intent.venue, intent.network)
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
    assert_execution_allowed(intent.venue, intent.network)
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
