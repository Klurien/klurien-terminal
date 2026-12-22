"""Order-intent lifecycle: preview, risk checks, user-wallet submission and reconciliation.

The server never signs and never submits an order. It freezes what the user
previewed (immutable intent), applies deterministic risk checks, stores the
browser-reported venue response, and optionally reconciles that claim against
the venue's public info endpoint. Provenance distinguishes reported results
from venue-confirmed results.
"""

from __future__ import annotations

import json
import re
import secrets
import uuid
from datetime import UTC, datetime, timedelta
from decimal import ROUND_DOWN, Decimal
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.config import settings
from app.models import OrderIntent, OrderIntentEvent, User, WalletLink
from app.services.auth import api_error
from app.services.execution.alerts import record_execution_alert
from app.services.execution.contracts import PerpAsset, VenueAdapter, VenueAdapterError
from app.services.execution.guard import assert_execution_allowed
from app.services.execution.risk import (
    TRIGGER_GUARD_BPS,
    OrderRiskInput,
    TriggerRiskInput,
    decimal_to_wire,
    evaluate_order_risk,
    evaluate_trigger_risk,
    trigger_guard_price,
)
from app.services.provenance import iso_utc

CLOID_RE = re.compile(r"^0x[0-9a-f]{32}$")
MAX_VENUE_RESPONSE_BYTES = 32_768
RECONCILABLE_STATUSES = {
    "submitted",
    "submission_unknown",
    "confirmed_open",
    "confirmed_filled",
    "confirmed_closed",
    "venue_rejected",
}
FINAL_STATUSES = {"confirmed_filled", "confirmed_closed", "venue_rejected"}


def _now() -> datetime:
    return datetime.now(UTC)


def _aware(value: datetime) -> datetime:
    return value if value.tzinfo is not None else value.replace(tzinfo=UTC)


def _parse_uuid(raw: str, code: str, message: str) -> uuid.UUID:
    try:
        return uuid.UUID(raw)
    except (ValueError, AttributeError) as exc:
        raise api_error(404, code, message) from exc


def _event(
    db: Session,
    intent_id: uuid.UUID,
    event_type: str,
    actor_user_id: uuid.UUID | None,
    payload: dict[str, Any],
) -> None:
    db.add(
        OrderIntentEvent(
            intent_id=intent_id,
            event_type=event_type,
            actor_user_id=actor_user_id,
            payload=payload,
        )
    )


def _normalize_cloid(raw: str | None) -> str:
    if raw is None or not raw.strip():
        return "0x" + secrets.token_hex(16)
    cloid = raw.strip().lower()
    if not CLOID_RE.match(cloid):
        raise api_error(
            422,
            "invalid_client_order_id",
            "client_order_id must be a 0x-prefixed 32-hex-character client order id.",
        )
    return cloid


def _active_wallet(db: Session, user: User, wallet_link_id: str) -> WalletLink:
    identifier = _parse_uuid(wallet_link_id, "wallet_not_found", "Wallet link not found.")
    link = db.execute(
        select(WalletLink).where(WalletLink.id == identifier, WalletLink.user_id == user.id)
    ).scalar_one_or_none()
    if link is None:
        raise api_error(404, "wallet_not_found", "Wallet link not found.")
    if link.revoked_at is not None:
        raise api_error(409, "wallet_revoked", "This wallet link has been revoked. Link the wallet again.")
    return link


def _get_owned_intent(db: Session, user: User, intent_id: str, *, for_update: bool = False) -> OrderIntent:
    identifier = _parse_uuid(intent_id, "intent_not_found", "Order intent not found.")
    statement = select(OrderIntent).where(OrderIntent.id == identifier, OrderIntent.user_id == user.id)
    if for_update:
        statement = statement.with_for_update()
    intent = db.execute(statement).scalar_one_or_none()
    if intent is None:
        raise api_error(404, "intent_not_found", "Order intent not found.")
    return intent


def expire_if_stale(db: Session, intent: OrderIntent, *, commit: bool = True) -> bool:
    """Move an unsigned, expired intent to the terminal ``expired`` state.

    ``commit=False`` keeps the caller's row lock and transaction open, for
    flows that must record an already-signed submission instead of discarding
    it just because the signing window elapsed.
    """
    if intent.status != "awaiting_signature":
        return False
    expires_at = _aware(intent.expires_at)
    if expires_at > _now():
        return False
    intent.status = "expired"
    _event(
        db,
        intent.id,
        "expired",
        intent.user_id,
        {"expired_at": iso_utc(expires_at)},
    )
    if commit:
        db.commit()
        db.refresh(intent)
    return True


def _mainnet_margin(
    adapter: VenueAdapter,
    wallet_address: str,
    *,
    notional: Decimal | None,
    leverage: Decimal | None,
    asset: PerpAsset | None,
) -> tuple[Decimal | None, Decimal | None, str | None]:
    """Read the owner's real venue account and compute free vs required margin.

    Fails closed: any unreadable account state is returned as an error string
    that the risk check turns into a rejection, never a pass.
    """
    required: Decimal | None = None
    if notional is not None:
        effective_leverage = leverage
        if effective_leverage is None:
            effective_leverage = Decimal(asset.max_leverage if asset is not None else 1)
        if effective_leverage < 1:
            effective_leverage = Decimal(1)
        required = (notional / effective_leverage).quantize(Decimal("0.01"), rounding=ROUND_DOWN)

    account_state = getattr(adapter, "account_state", None)
    if account_state is None:
        return None, required, "The venue adapter does not expose account state."
    try:
        payload = account_state(wallet_address)
    except VenueAdapterError as exc:
        return None, required, f"{exc.code}: {exc.message}"
    state = payload.get("state") if isinstance(payload, dict) else None
    summary = state.get("crossMarginSummary") if isinstance(state, dict) else None
    if not isinstance(summary, dict):
        return None, required, "Venue account state did not include a margin summary."
    try:
        account_value = Decimal(str(summary.get("accountValue")))
        margin_used = Decimal(str(summary.get("totalMarginUsed")))
    except Exception:  # noqa: BLE001 - invalid venue payload must fail closed
        return None, required, "Venue account margin values were not numeric."
    if not account_value.is_finite() or not margin_used.is_finite():
        return None, required, "Venue account margin values were not finite."
    return (account_value - margin_used), required, None


def _venue_position(
    adapter: VenueAdapter,
    wallet_address: str,
    coin: str,
) -> tuple[Decimal | None, str | None]:
    """Read the signed-in owner's signed position size for ``coin``.

    Returns ``(None, error)`` when the venue account cannot be read or parsed;
    trigger risk checks fail closed on that error. A missing position is 0.
    """
    account_state = getattr(adapter, "account_state", None)
    if account_state is None:
        return None, "The venue adapter does not expose account state."
    try:
        payload = account_state(wallet_address)
    except VenueAdapterError as exc:
        return None, f"{exc.code}: {exc.message}"
    state = payload.get("state") if isinstance(payload, dict) else None
    if not isinstance(state, dict):
        return None, "Venue account state did not include a position summary."
    positions = state.get("assetPositions")
    if positions is None:
        return Decimal(0), None
    if not isinstance(positions, list):
        return None, "Venue account state did not include a valid position list."
    for item in positions:
        position = item.get("position") if isinstance(item, dict) else None
        if not isinstance(position, dict):
            continue
        if str(position.get("coin", "")).lower() != coin.lower():
            continue
        raw = position.get("szi")
        try:
            szi = Decimal(str(raw))
        except Exception:  # noqa: BLE001 - malformed venue payload must fail closed
            return None, "Venue position size was not numeric."
        if not szi.is_finite():
            return None, "Venue position size was not finite."
        return szi, None
    return Decimal(0), None


def create_order_intent(
    db: Session,
    user: User,
    *,
    adapter: VenueAdapter,
    venue: str,
    network: str,
    wallet_link_id: str,
    symbol: str,
    side: str,
    order_type: str,
    time_in_force: str,
    size: Decimal | None,
    notional_usd: Decimal | None,
    limit_price: Decimal | None,
    reduce_only: bool,
    leverage: Decimal | None,
    client_order_id: str | None,
    trigger_kind: str | None = None,
    trigger_px: Decimal | None = None,
) -> OrderIntent:
    assert_execution_allowed(venue, network, db=db, user=user)
    if order_type not in {"limit", "market", "trigger"}:
        raise api_error(422, "unsupported_order_type", f"Order type '{order_type}' is not supported.")
    if order_type == "trigger":
        if (
            trigger_kind not in {"tp", "sl"}
            or trigger_px is None
            or not trigger_px.is_finite()
            or trigger_px <= 0
        ):
            raise api_error(
                422,
                "invalid_trigger_order",
                "Trigger orders require trigger_kind ('tp' or 'sl') and a positive trigger_px.",
            )
        if not reduce_only:
            raise api_error(
                422,
                "trigger_requires_reduce_only",
                "Trigger orders must be reduce-only so they can only close an existing position.",
            )
        if size is None or notional_usd is not None:
            raise api_error(
                422,
                "trigger_requires_size",
                "Trigger orders require an explicit base-asset size; notional_usd is not accepted.",
            )
        if limit_price is not None:
            raise api_error(
                422,
                "trigger_limit_price_server_computed",
                "Omit limit_price for trigger orders; the server computes the 10% worst-fill guard "
                "from trigger_px.",
            )
        if leverage is not None:
            raise api_error(
                422,
                "trigger_leverage_not_applicable",
                "Leverage preview does not apply to reduce-only trigger orders.",
            )
        # Trigger orders carry no time-in-force; keep the stored value neutral.
        time_in_force = "Gtc"
    else:
        if trigger_kind is not None or trigger_px is not None:
            raise api_error(
                422,
                "trigger_fields_require_trigger_order",
                "trigger_kind and trigger_px are only valid when order_type is 'trigger'.",
            )
        if limit_price is None or not limit_price.is_finite() or limit_price <= 0:
            raise api_error(
                422,
                "limit_price_required",
                "limit_price is required for limit and market orders.",
            )
        if order_type == "market":
            # Hyperliquid has no native market order: it is an IOC limit at a
            # marketable price, and the price is the user's worst acceptable fill.
            time_in_force = "Ioc"
    wallet = _active_wallet(db, user, wallet_link_id)
    cloid = _normalize_cloid(client_order_id)
    duplicate = db.execute(
        select(OrderIntent.id).where(
            OrderIntent.wallet_address == wallet.address,
            OrderIntent.cloid == cloid,
        )
    ).scalar_one_or_none()
    if duplicate is not None:
        raise api_error(409, "duplicate_client_order_id", "That client order id has already been used.")

    now = _now()
    recent_intents = db.execute(
        select(func.count())
        .select_from(OrderIntent)
        .where(
            OrderIntent.user_id == user.id,
            OrderIntent.created_at >= now - timedelta(minutes=1),
        )
    ).scalar_one()
    if recent_intents >= settings.execution_max_intents_per_minute:
        raise api_error(
            429,
            "intent_rate_limited",
            "Too many order intents in the last minute. Wait before creating another.",
        )
    asset = None
    asset_error: str | None = None
    venue_metadata: dict[str, Any] = {"venue": venue, "network": network}
    try:
        meta = adapter.perp_asset(symbol)
    except VenueAdapterError as exc:
        if exc.code != "asset_not_listed":
            raise api_error(exc.status_code, exc.code, exc.message) from exc
        asset_error = exc.message
        venue_metadata.update(
            {
                "error": exc.message,
                "error_code": exc.code,
                "endpoint": getattr(adapter, "base_url", None),
            }
        )
    else:
        asset = meta.asset
        venue_metadata.update(
            {
                "asset": {
                    "name": asset.name,
                    "index": asset.index,
                    "sz_decimals": asset.sz_decimals,
                    "max_leverage": asset.max_leverage,
                    "margin_table_id": asset.margin_table_id,
                },
                "raw_entry": meta.raw_entry,
                "retrieved_at": iso_utc(meta.retrieved_at),
                "endpoint": meta.endpoint,
                "info_endpoint": f"{meta.endpoint}/info",
                "source": meta.source,
                "universe_size": meta.universe_size,
            }
        )

    effective_size: Decimal | None = None
    if order_type == "trigger":
        effective_size = size
    elif size is not None:
        effective_size = size
    elif asset is not None and notional_usd is not None and limit_price is not None:
        quantum = Decimal(1).scaleb(-asset.sz_decimals)
        effective_size = (notional_usd / limit_price).quantize(quantum, rounding=ROUND_DOWN)

    notional: Decimal | None = None
    execution_limit: Decimal
    if order_type == "trigger":
        assert trigger_px is not None
        if effective_size is not None:
            notional = (effective_size * trigger_px).quantize(Decimal("0.00000001"), rounding=ROUND_DOWN)
        # The wallet signs an explicit worst-fill limit price derived from the
        # trigger with the venue's 10% market TP/SL slippage guard. Without
        # asset metadata the intent is rejected; the stored value is nominal.
        execution_limit = trigger_guard_price(
            trigger_px,
            side,
            asset.sz_decimals if asset is not None else 2,
        )
    else:
        assert limit_price is not None
        execution_limit = limit_price
        if effective_size is not None:
            notional = (effective_size * limit_price).quantize(Decimal("0.00000001"), rounding=ROUND_DOWN)

    reference_mid: Decimal | None = None
    reference_error: str | None = None
    if order_type == "market":
        try:
            reference_mid = Decimal(adapter.mid(symbol).mid)
        except (VenueAdapterError, ArithmeticError) as exc:
            reference_error = (
                f"{exc.code}: {exc.message}"
                if isinstance(exc, VenueAdapterError)
                else "Venue mid was not a valid decimal."
            )

    position_szi: Decimal | None = None
    position_error: str | None = None
    reference_mark: Decimal | None = None
    trigger_reference_error: str | None = None
    if order_type == "trigger":
        if asset is None:
            trigger_reference_error = "Asset metadata is unavailable."
            position_error = "Asset metadata is unavailable."
        else:
            try:
                mark = adapter.mark(symbol)
                reference_mark = Decimal(mark.mark)
            except (VenueAdapterError, ArithmeticError) as exc:
                trigger_reference_error = (
                    f"{exc.code}: {exc.message}"
                    if isinstance(exc, VenueAdapterError)
                    else "Venue mark was not a valid decimal."
                )
                venue_metadata["trigger_reference"] = {
                    "error": trigger_reference_error,
                    "endpoint": getattr(adapter, "base_url", None),
                }
            else:
                venue_metadata["trigger_reference"] = {
                    "asset": mark.asset,
                    "mark": decimal_to_wire(reference_mark),
                    "retrieved_at": iso_utc(mark.retrieved_at),
                    "source": mark.source,
                }
            position_szi, position_error = _venue_position(adapter, wallet.address, asset.name)
            if position_error:
                venue_metadata["position"] = {
                    "coin": asset.name,
                    "error": position_error,
                }
            elif position_szi is not None:
                venue_metadata["position"] = {
                    "coin": asset.name,
                    "size": decimal_to_wire(position_szi),
                    "side": ("long" if position_szi > 0 else ("short" if position_szi < 0 else "flat")),
                }

    max_notional = Decimal(
        str(
            settings.execution_mainnet_max_notional_usd
            if network == "mainnet"
            else settings.execution_testnet_max_notional_usd
        )
    )
    if order_type == "trigger":
        assert trigger_px is not None
        report = evaluate_trigger_risk(
            TriggerRiskInput(
                asset=asset,
                size=effective_size,
                trigger_px=trigger_px,
                trigger_kind=trigger_kind or "",
                execution_price=execution_limit,
                side=side,
                reduce_only=reduce_only,
                position_szi=position_szi,
                position_error=position_error,
                reference_mark=reference_mark,
                reference_error=trigger_reference_error,
                max_notional_usd=max_notional,
                wallet_verified=wallet.revoked_at is None and wallet.verified_at is not None,
                network_allowed=True,
                asset_error=asset_error,
                network=network,
            )
        )
    else:
        available_margin: Decimal | None = None
        required_margin: Decimal | None = None
        account_state_error: str | None = None
        if network == "mainnet":
            available_margin, required_margin, account_state_error = _mainnet_margin(
                adapter,
                wallet.address,
                notional=notional,
                leverage=leverage,
                asset=asset,
            )
        report = evaluate_order_risk(
            OrderRiskInput(
                asset=asset,
                size=effective_size,
                limit_price=execution_limit,
                notional_usd=notional,
                leverage=leverage,
                max_notional_usd=max_notional,
                wallet_verified=wallet.revoked_at is None and wallet.verified_at is not None,
                network_allowed=True,
                asset_error=asset_error,
                network=network,
                side=side,
                market_order=order_type == "market",
                reference_mid=reference_mid,
                max_slippage_bps=Decimal(str(settings.execution_max_slippage_bps)),
                reference_error=reference_error,
                available_margin_usd=available_margin,
                required_margin_usd=required_margin,
                account_state_error=account_state_error,
            )
        )
    status = "awaiting_signature" if report.passed else "rejected"
    expires_at = now + timedelta(seconds=settings.execution_intent_ttl_s)

    action_preview: dict[str, Any]
    if asset is not None and effective_size is not None:
        wire_price = decimal_to_wire(execution_limit)
        wire_size = decimal_to_wire(effective_size)
        if order_type == "trigger":
            assert trigger_px is not None
            wire_trigger = decimal_to_wire(trigger_px)
            request = {
                "a": asset.index,
                "b": side == "buy",
                "p": wire_price,
                "s": wire_size,
                "r": True,
                "t": {
                    "trigger": {
                        "isMarket": True,
                        "triggerPx": wire_trigger,
                        "tpsl": trigger_kind,
                    }
                },
                "c": cloid,
            }
        else:
            request = {
                "a": asset.index,
                "b": side == "buy",
                "p": wire_price,
                "s": wire_size,
                "r": reduce_only,
                "t": {"limit": {"tif": time_in_force}},
                "c": cloid,
            }
        signing = {
            "owner": "user_browser_wallet",
            "address": wallet.address,
            "scheme": "Hyperliquid L1 action (EIP-712 typed data)",
            "typed_data_primary_type": "Agent",
            "typed_data_domain": {
                "name": "Exchange",
                "version": "1",
                "chainId": 1337,
                "verifyingContract": "0x0000000000000000000000000000000000000000",
            },
            "is_testnet": network == "testnet",
            "sdk": "@nktkas/hyperliquid",
            "server_can_sign": False,
            "signature_storage": "not_stored",
        }
        common_notes = [
            "The user's wallet signs EIP-712 typed data; Klurien never sees private keys.",
            "Klurien does not relay or submit the order; the browser sends it directly to the venue.",
        ]
        if order_type == "trigger":
            assert trigger_px is not None
            kind_label = "take-profit" if trigger_kind == "tp" else "stop-loss"
            position_label = "long" if position_szi is not None and position_szi > 0 else "short"
            notes = common_notes + [
                f"Reduce-only {kind_label} trigger: closes up to {wire_size} {asset.name} of the "
                f"existing {position_label} position when Hyperliquid's mark price crosses "
                f"{wire_trigger}.",
                "Market-on-trigger: the worst acceptable fill is "
                f"{wire_price} (10% guard from the trigger), matching Hyperliquid's market TP/SL "
                "slippage tolerance.",
                "Hyperliquid evaluates TP/SL triggers against its mark price, not the last trade or "
                "mid. If the position is closed first, the reduce-only trigger is cancelled or "
                "rejected by the venue.",
                (
                    "Testnet only: no real-money funds can move with this intent."
                    if network == "testnet"
                    else "MAINNET: this action moves real funds once signed and submitted by your wallet."
                ),
            ]
            action_preview = {
                "available": True,
                "venue": venue,
                "network": network,
                "order_type": order_type,
                "trigger": {
                    "kind": trigger_kind,
                    "tpsl": trigger_kind,
                    "trigger_px": wire_trigger,
                    "is_market": True,
                    "execution_price": wire_price,
                    "guard_bps": int(TRIGGER_GUARD_BPS),
                    "reference_mark": (
                        decimal_to_wire(reference_mark) if reference_mark is not None else None
                    ),
                },
                "action": {"type": "order", "orders": [request], "grouping": "na"},
                "request": request,
                "cloid": cloid,
                "signing": signing,
                "notes": notes,
            }
        else:
            notes = (
                common_notes
                + [
                    "Requested leverage is a margin-preview input only; venue account leverage is unchanged "
                    "by this order action.",
                    (
                        "Testnet only: no real-money funds can move with this intent."
                        if network == "testnet"
                        else "MAINNET: this action moves real funds once signed and submitted by your wallet."
                    ),
                ]
                + (
                    [
                        "Market order: signed as an IOC limit at the displayed worst acceptable price; "
                        "unfilled size is cancelled by the venue."
                    ]
                    if order_type == "market"
                    else []
                )
            )
            action_preview = {
                "available": True,
                "venue": venue,
                "network": network,
                "order_type": order_type,
                "action": {"type": "order", "orders": [request], "grouping": "na"},
                "request": request,
                "cloid": cloid,
                "signing": signing,
                "notes": notes,
            }
    else:
        action_preview = {
            "available": False,
            "reason": asset_error or "Asset metadata or size is unavailable.",
            "venue": venue,
            "network": network,
            "order_type": order_type,
        }

    intent = OrderIntent(
        user_id=user.id,
        wallet_link_id=wallet.id,
        venue=venue,
        network=network,
        wallet_address=wallet.address,
        symbol=symbol.strip(),
        venue_asset=asset.name if asset else None,
        asset_index=asset.index if asset else None,
        side=side,
        order_type=order_type,
        time_in_force=time_in_force,
        size=effective_size,
        limit_price=execution_limit,
        trigger_kind=trigger_kind if order_type == "trigger" else None,
        trigger_px=trigger_px if order_type == "trigger" else None,
        trigger_is_market=True if order_type == "trigger" else None,
        requested_notional_usd=notional_usd,
        notional_usd=notional,
        leverage=leverage,
        reduce_only=reduce_only,
        cloid=cloid,
        status=status,
        risk_passed=report.passed,
        risk_checks=report.as_dicts(),
        rejection_code=report.rejection_code,
        rejection_message=report.rejection_message,
        venue_metadata=venue_metadata,
        action_preview=action_preview,
        expires_at=expires_at,
    )
    db.add(intent)
    db.flush()
    _event(
        db,
        intent.id,
        "intent_created",
        user.id,
        {
            "venue": venue,
            "network": network,
            "symbol": intent.symbol,
            "side": side,
            "order_type": order_type,
            "time_in_force": time_in_force,
            "size": decimal_to_wire(effective_size) if effective_size is not None else None,
            "limit_price": decimal_to_wire(execution_limit),
            "trigger_kind": trigger_kind if order_type == "trigger" else None,
            "trigger_px": (
                decimal_to_wire(trigger_px) if order_type == "trigger" and trigger_px is not None else None
            ),
            "cloid": cloid,
            "risk_passed": report.passed,
            "status": status,
        },
    )
    if report.passed:
        _event(
            db,
            intent.id,
            "risk_passed",
            user.id,
            {"check_count": len(report.checks)},
        )
    else:
        _event(
            db,
            intent.id,
            "risk_rejected",
            user.id,
            {"code": report.rejection_code, "message": report.rejection_message},
        )
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise api_error(
            409, "duplicate_client_order_id", "That client order id has already been used."
        ) from exc
    db.refresh(intent)
    return intent


def get_order_intent(db: Session, user: User, intent_id: str, *, expire: bool = True) -> OrderIntent:
    intent = _get_owned_intent(db, user, intent_id)
    if expire:
        expire_if_stale(db, intent)
    return intent


def list_order_intents(db: Session, user: User, *, limit: int = 25) -> list[OrderIntent]:
    rows = list(
        db.execute(
            select(OrderIntent)
            .where(OrderIntent.user_id == user.id)
            .order_by(OrderIntent.created_at.desc())
            .limit(limit)
        )
        .scalars()
        .all()
    )
    for row in rows:
        expire_if_stale(db, row)
    return rows


def cancel_order_intent(db: Session, user: User, intent_id: str) -> OrderIntent:
    # Lock the row so a concurrent submission and cancel cannot both win.
    intent = _get_owned_intent(db, user, intent_id, for_update=True)
    if expire_if_stale(db, intent):
        raise api_error(409, "intent_expired", "This order intent has expired.")
    if intent.status != "awaiting_signature":
        raise api_error(
            409,
            "intent_not_cancellable",
            f"Intent is '{intent.status}' and can no longer be cancelled before signing.",
        )
    intent.status = "cancelled"
    _event(db, intent.id, "cancelled", user.id, {})
    db.commit()
    db.refresh(intent)
    return intent


def record_venue_cancel(
    db: Session,
    user: User,
    intent_id: str,
    *,
    outcome: str,
    venue_response: dict[str, Any],
    adapter: VenueAdapter,
) -> OrderIntent:
    """Record the browser wallet's signed venue-side cancel and reconcile it.

    The cancel itself is signed and submitted by the user's wallet; the server
    only stores the reported outcome and verifies it against the venue's
    public orderStatus by cloid.
    """
    intent = _get_owned_intent(db, user, intent_id, for_update=True)
    if intent.status not in {"submitted", "confirmed_open", "submission_unknown"}:
        raise api_error(
            409,
            "intent_not_cancellable_at_venue",
            f"Intent is '{intent.status}' and has no venue order to cancel.",
        )
    if intent.venue_oid is None:
        raise api_error(
            409,
            "venue_order_id_unknown",
            "The venue order id is unknown. Reconcile the intent before cancelling.",
        )
    try:
        encoded = json.dumps(venue_response, separators=(",", ":"))
    except (TypeError, ValueError) as exc:
        raise api_error(422, "invalid_venue_response", "venue_response must be a JSON object.") from exc
    if len(encoded.encode("utf-8")) > MAX_VENUE_RESPONSE_BYTES:
        raise api_error(413, "venue_response_too_large", "venue_response exceeds the 32 KB audit limit.")

    cancel_status = {"ok": "reported_ok", "error": "reported_failed", "unknown": "unknown"}[outcome]
    now = _now()
    intent.cancel_status = cancel_status
    intent.cancel_venue_response = venue_response
    intent.cancel_reported_at = now
    _event(
        db,
        intent.id,
        "venue_cancel_reported",
        user.id,
        {
            "outcome": outcome,
            "cancel_status": cancel_status,
            "oid": intent.venue_oid,
            "cloid": intent.cloid,
            "server_verified": False,
        },
    )
    db.commit()
    db.refresh(intent)

    if outcome == "ok":
        try:
            intent = reconcile_intent(db, user, intent_id, adapter=adapter, _intent=intent)
        except Exception:  # noqa: BLE001 - reported cancel stays recorded; reconcile is best effort
            db.rollback()
            return get_order_intent(db, user, intent_id)
        if intent.status == "confirmed_closed":
            intent.cancel_status = "confirmed_cancelled"
            intent.cancel_reconciled_at = _now()
            _event(
                db,
                intent.id,
                "venue_cancel_confirmed",
                user.id,
                {"oid": intent.venue_oid, "cloid": intent.cloid},
            )
            db.commit()
            db.refresh(intent)
        elif intent.status == "confirmed_filled":
            # The cancel may have been accepted, but the venue filled the order
            # first. Never leave "reported_ok" next to a filled order.
            intent.cancel_status = "filled_before_cancel"
            intent.cancel_reconciled_at = _now()
            _event(
                db,
                intent.id,
                "venue_cancel_superseded_by_fill",
                user.id,
                {"oid": intent.venue_oid, "cloid": intent.cloid},
            )
            record_execution_alert(
                db,
                kind="cancel_superseded_by_fill",
                severity="medium",
                message="A wallet-signed cancel was reported, but the venue filled the order first.",
                intent_id=intent.id,
                payload={"oid": intent.venue_oid, "cloid": intent.cloid},
            )
            db.commit()
            db.refresh(intent)
    return intent


def _extract_statuses(venue_response: dict[str, Any]) -> list[Any]:
    response = venue_response.get("response")
    data = response.get("data") if isinstance(response, dict) else None
    statuses = data.get("statuses") if isinstance(data, dict) else None
    return statuses if isinstance(statuses, list) else []


def _extract_oid(statuses: list[Any]) -> int | None:
    for item in statuses:
        if not isinstance(item, dict):
            continue
        for key in ("resting", "filled"):
            nested = item.get(key)
            if isinstance(nested, dict) and isinstance(nested.get("oid"), int):
                return nested["oid"]
    return None


def _error_messages(venue_response: dict[str, Any], statuses: list[Any]) -> list[str]:
    errors: list[str] = []
    for item in statuses:
        if isinstance(item, dict) and isinstance(item.get("error"), str):
            errors.append(item["error"])
    for key in ("error", "message", "detail", "response"):
        value = venue_response.get(key)
        if isinstance(value, str) and value and value not in errors:
            errors.append(value)
    return errors


def _interpret_venue_response(outcome: str, venue_response: dict[str, Any]) -> tuple[bool, str, int | None]:
    statuses = _extract_statuses(venue_response)
    errors = _error_messages(venue_response, statuses)
    top_status = venue_response.get("status")
    oid = _extract_oid(statuses)
    if outcome != "ok":
        message = errors[0] if errors else "Wallet or venue reported that the submission failed."
        return False, message, oid
    if top_status != "ok":
        message = errors[0] if errors else f"Venue response status was '{top_status or 'missing'}'."
        return False, message, oid
    if errors:
        return False, "; ".join(errors[:3]), oid
    return True, "Venue accepted the order submission.", oid


def record_submission(
    db: Session,
    user: User,
    intent_id: str,
    *,
    outcome: str,
    venue_response: dict[str, Any],
    adapter: VenueAdapter,
) -> OrderIntent:
    # Lock the intent row before validating status so parallel submissions
    # cannot both pass the check.
    intent = _get_owned_intent(db, user, intent_id, for_update=True)
    previous_status = intent.status
    if previous_status == "rejected":
        raise api_error(409, "intent_rejected", "This intent failed risk checks and cannot be signed.")
    if previous_status in {
        "submitted",
        "submission_unknown",
        "confirmed_open",
        "confirmed_filled",
        "confirmed_closed",
        "venue_rejected",
        "submit_failed",
    }:
        raise api_error(
            409,
            "intent_already_recorded",
            f"Intent is '{previous_status}' and already has a recorded submission.",
        )

    # TTL expiry and wallet revocation must never discard an already-signed
    # submission: the order may exist at the venue. Record the flag in the
    # audit trail and continue to an honest, reconcilable state instead.
    ttl_expired = expire_if_stale(db, intent, commit=False)
    wallet = db.get(WalletLink, intent.wallet_link_id)
    wallet_revoked = wallet is None or wallet.revoked_at is not None

    try:
        encoded = json.dumps(venue_response, separators=(",", ":"))
    except (TypeError, ValueError) as exc:
        raise api_error(422, "invalid_venue_response", "venue_response must be a JSON object.") from exc
    if len(encoded.encode("utf-8")) > MAX_VENUE_RESPONSE_BYTES:
        raise api_error(413, "venue_response_too_large", "venue_response exceeds the 32 KB audit limit.")

    if ttl_expired:
        _event(
            db,
            intent.id,
            "submission_after_expiry",
            user.id,
            {
                "previous_status": previous_status,
                "note": "The signing window elapsed before the result was recorded.",
            },
        )
        record_execution_alert(
            db,
            kind="submission_after_expiry",
            severity="high",
            message=(
                "A signed order result arrived after the intent TTL; it was recorded and is reconcilable."
            ),
            intent_id=intent.id,
            payload={"previous_status": previous_status},
        )
    if wallet_revoked:
        _event(
            db,
            intent.id,
            "submission_after_wallet_revocation",
            user.id,
            {"wallet_link_id": str(intent.wallet_link_id)},
        )
        record_execution_alert(
            db,
            kind="submission_after_wallet_revocation",
            severity="high",
            message=(
                "A signed order result arrived after the wallet link was revoked; it was "
                "recorded and is reconcilable."
            ),
            intent_id=intent.id,
            payload={"wallet_link_id": str(intent.wallet_link_id)},
        )
    if previous_status == "cancelled":
        _event(
            db,
            intent.id,
            "submission_after_cancel",
            user.id,
            {"note": "An unsigned-intent cancel raced with a wallet submission."},
        )

    accepted, message, oid = _interpret_venue_response(outcome, venue_response)
    now = _now()
    intent.venue_response = venue_response
    intent.submitted_at = now
    if oid is not None:
        intent.venue_oid = oid
    if outcome == "unknown":
        # The signed action left the browser, but no venue response arrived
        # (transport timeout/abort). Neither accepted nor rejected is known;
        # the intent stays reconcilable by its cloid so the venue decides.
        intent.status = "submission_unknown"
        intent.rejection_code = None
        intent.rejection_message = None
        _event(
            db,
            intent.id,
            "submission_unknown",
            user.id,
            {
                "message": message,
                "venue_response_received": bool(venue_response),
                "server_verified": False,
            },
        )
        db.commit()
        db.refresh(intent)
        return intent
    if accepted:
        intent.status = "submitted"
        _event(
            db,
            intent.id,
            "submission_reported",
            user.id,
            {"outcome": "ok", "oid": oid, "server_verified": False},
        )
        db.commit()
        db.refresh(intent)
        return reconcile_intent(db, user, str(intent.id), adapter=adapter, _intent=intent)

    intent.status = "submit_failed"
    intent.rejection_code = (
        "venue_rejected" if venue_response.get("status") == "ok" else "submission_rejected"
    )
    intent.rejection_message = message
    _event(
        db,
        intent.id,
        "submission_failed",
        user.id,
        {"outcome": outcome, "message": message},
    )
    db.commit()
    db.refresh(intent)
    return intent


def _lock_intent(db: Session, user: User, intent_id: uuid.UUID) -> OrderIntent:
    """Re-read the intent under a row lock, bypassing stale identity-map state."""
    row = db.execute(
        select(OrderIntent)
        .where(OrderIntent.id == intent_id, OrderIntent.user_id == user.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    ).scalar_one_or_none()
    if row is None:
        raise api_error(404, "intent_not_found", "Order intent not found.")
    return row


def reconcile_intent(
    db: Session,
    user: User,
    intent_id: str,
    *,
    adapter: VenueAdapter,
    _intent: OrderIntent | None = None,
) -> OrderIntent:
    intent = _intent or get_order_intent(db, user, intent_id)
    if intent.status not in RECONCILABLE_STATUSES:
        raise api_error(
            409,
            "intent_not_submitted",
            f"Intent is '{intent.status}' and has no accepted submission to reconcile.",
        )
    intent_id_value = intent.id
    wallet_address = intent.wallet_address
    cloid = intent.cloid
    venue_oid = intent.venue_oid
    now = _now()
    try:
        venue_status = adapter.order_status(wallet_address, cloid, venue_oid)
    except VenueAdapterError as exc:
        # Re-read under the lock before writing: a concurrent reconcile may
        # have advanced this intent while the venue call was in flight.
        intent = _lock_intent(db, user, intent_id_value)
        if intent.status not in RECONCILABLE_STATUSES:
            db.rollback()
            return intent
        intent.reconciliation = {
            "status": "unavailable",
            "error_code": exc.code,
            "message": exc.message,
            "checked_at": iso_utc(now),
        }
        intent.reconciled_at = now
        _event(
            db,
            intent.id,
            "reconcile_unavailable",
            user.id,
            {"code": exc.code, "message": exc.message},
        )
        record_execution_alert(
            db,
            kind="reconcile_unavailable",
            severity="medium",
            message="The venue could not be reached to reconcile a submitted order.",
            intent_id=intent.id,
            payload={"code": exc.code, "message": exc.message},
        )
        db.commit()
        db.refresh(intent)
        return intent

    # Serialize state application and re-read: never apply a result computed
    # from a stale row. This prevents an older "open" response from
    # overwriting a newer "filled"/"canceled" terminal state.
    intent = _lock_intent(db, user, intent_id_value)
    if intent.status not in RECONCILABLE_STATUSES:
        db.rollback()
        return intent
    previous = intent.status
    venue_state = venue_status.status
    reported_cloid = venue_status.cloid
    # A confirmation must prove it belongs to this intent: the venue response
    # has to carry the same cloid. Omitting it is not a match.
    cloid_matches = reported_cloid is not None and reported_cloid.lower() == cloid.lower()
    if venue_state == "unknownOid":
        reconciliation_status = "not_found"
        new_status = previous
    elif not cloid_matches:
        # Never confirm a status returned for a different order than the intent.
        reconciliation_status = "cloid_mismatch"
        new_status = previous
        record_execution_alert(
            db,
            kind="cloid_mismatch",
            severity="high",
            message="The venue returned an order whose cloid does not match this intent.",
            intent_id=intent.id,
            payload={"reported_cloid": reported_cloid, "intent_cloid": intent.cloid},
        )
    elif venue_state in {"open", "triggered", "waitingForTrigger"}:
        reconciliation_status = "found"
        new_status = "confirmed_open"
    elif venue_state == "filled":
        reconciliation_status = "found"
        new_status = "confirmed_filled"
    elif venue_state == "rejected" or venue_state.endswith("Rejected"):
        reconciliation_status = "found"
        new_status = "venue_rejected"
    elif venue_state in {"canceled", "scheduledCancel"} or venue_state.endswith("Canceled"):
        reconciliation_status = "found"
        new_status = "confirmed_closed"
    else:
        reconciliation_status = "found_unknown_status"
        new_status = previous

    # Once an order is confirmed final at the venue, reconciliation never
    # downgrades it based on stale or inconsistent info responses. A
    # conflicting terminal response is recorded as an anomaly event without
    # overwriting the confirmed state or its evidence.
    if previous in FINAL_STATUSES and new_status != previous:
        _event(
            db,
            intent.id,
            "reconcile_conflict_ignored",
            user.id,
            {
                "previous_status": previous,
                "observed_venue_status": venue_state,
                "observed_reported_cloid": reported_cloid,
                "oid": venue_status.oid,
            },
        )
        record_execution_alert(
            db,
            kind="reconcile_conflict",
            severity="high",
            message="Conflicting terminal venue states were observed; the first confirmed state was kept.",
            intent_id=intent.id,
            payload={"previous_status": previous, "observed_venue_status": venue_state},
        )
        db.commit()
        db.refresh(intent)
        return intent

    intent.status = new_status
    if venue_status.oid is not None:
        intent.venue_oid = venue_status.oid
    intent.reconciliation = {
        "status": reconciliation_status,
        "venue_status": venue_state,
        "found": venue_state != "unknownOid" and cloid_matches,
        "cloid_matches": cloid_matches,
        "reported_cloid": reported_cloid,
        "oid": venue_status.oid,
        "remaining_size": venue_status.remaining_size,
        "original_size": venue_status.original_size,
        "filled_size": venue_status.filled_size,
        "checked_at": iso_utc(venue_status.retrieved_at),
        "source": venue_status.source,
        "raw": venue_status.raw,
    }
    intent.reconciled_at = now
    _event(
        db,
        intent.id,
        "reconciled",
        user.id,
        {
            "venue_status": venue_state,
            "previous_status": previous,
            "status": new_status,
            "oid": venue_status.oid,
            "reported_cloid": reported_cloid,
            "cloid_matches": cloid_matches,
        },
    )
    db.commit()
    db.refresh(intent)
    return intent


def list_intent_events(db: Session, intent_id: uuid.UUID) -> list[OrderIntentEvent]:
    return list(
        db.execute(
            select(OrderIntentEvent)
            .where(OrderIntentEvent.intent_id == intent_id)
            .order_by(OrderIntentEvent.id.asc())
        )
        .scalars()
        .all()
    )


def _decimal_out(value: Decimal | None) -> str | None:
    return decimal_to_wire(value) if value is not None else None


def intent_out(intent: OrderIntent, events: list[OrderIntentEvent] | None = None) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "id": str(intent.id),
        "venue": intent.venue,
        "network": intent.network,
        "status": intent.status,
        "wallet": {
            "link_id": str(intent.wallet_link_id),
            "address": intent.wallet_address,
        },
        "symbol": intent.symbol,
        "venue_asset": intent.venue_asset,
        "asset_index": intent.asset_index,
        "side": intent.side,
        "order_type": intent.order_type,
        "time_in_force": intent.time_in_force,
        "size": _decimal_out(intent.size),
        "limit_price": _decimal_out(intent.limit_price),
        "trigger_kind": intent.trigger_kind,
        "trigger_px": _decimal_out(intent.trigger_px),
        "trigger_is_market": intent.trigger_is_market,
        "requested_notional_usd": _decimal_out(intent.requested_notional_usd),
        "notional_usd": _decimal_out(intent.notional_usd),
        "leverage": _decimal_out(intent.leverage),
        "reduce_only": intent.reduce_only,
        "cloid": intent.cloid,
        "risk_passed": intent.risk_passed,
        "risk_checks": intent.risk_checks,
        "rejection_code": intent.rejection_code,
        "rejection_message": intent.rejection_message,
        "venue_metadata": intent.venue_metadata,
        "action_preview": intent.action_preview,
        "expires_at": iso_utc(intent.expires_at),
        "venue_oid": intent.venue_oid,
        "venue_response": intent.venue_response,
        "reconciliation": intent.reconciliation,
        "reconciled_at": iso_utc(intent.reconciled_at),
        "submitted_at": iso_utc(intent.submitted_at),
        "cancel": {
            "status": intent.cancel_status,
            "venue_response": intent.cancel_venue_response,
            "reported_at": iso_utc(intent.cancel_reported_at),
            "reconciled_at": iso_utc(intent.cancel_reconciled_at),
        },
        "created_at": iso_utc(intent.created_at),
        "execution_path": {
            "signing": "user_browser_wallet_only",
            "submission": "browser_direct_to_venue",
            "server_role": "intent_risk_audit_reconciliation",
            "server_can_sign": False,
            "signature_stored": False,
        },
    }
    if events is not None:
        payload["events"] = [
            {
                "id": event.id,
                "type": event.event_type,
                "payload": event.payload,
                "created_at": iso_utc(event.created_at),
            }
            for event in events
        ]
    return payload
