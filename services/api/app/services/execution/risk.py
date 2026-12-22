"""Deterministic pre-signature risk checks for testnet order intents."""

from __future__ import annotations

from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal

from app.services.execution.contracts import PerpAsset, RiskCheck, RiskReport

# Hyperliquid tick/lot rules for perpetuals (official docs, tick-and-lot-size):
# - prices: up to 5 significant figures, max decimals = 6 - szDecimals
# - integer prices are always allowed regardless of significant figures
# - sizes: rounded to the asset's szDecimals
# - minimum order value: $10
MIN_TESTNET_NOTIONAL_USD = Decimal("10")
MAX_PRICE_SIG_FIGS = 5
PERP_MAX_DECIMALS = 6
# Hyperliquid market TP/SL orders carry a 10% slippage tolerance. The guard
# price we sign for a market-on-trigger order preserves that bound explicitly.
TRIGGER_GUARD_BPS = Decimal("1000")


@dataclass(frozen=True)
class OrderRiskInput:
    asset: PerpAsset | None
    size: Decimal | None
    limit_price: Decimal
    notional_usd: Decimal | None
    leverage: Decimal | None
    max_notional_usd: Decimal
    wallet_verified: bool
    network_allowed: bool
    asset_error: str | None = None
    network: str = "testnet"
    side: str = "buy"
    market_order: bool = False
    reference_mid: Decimal | None = None
    max_slippage_bps: Decimal = Decimal("100")
    reference_error: str | None = None
    available_margin_usd: Decimal | None = None
    required_margin_usd: Decimal | None = None
    account_state_error: str | None = None


def decimal_places(value: Decimal) -> int:
    normalized = value.normalize()
    exponent = normalized.as_tuple().exponent
    if not isinstance(exponent, int):
        return 0
    return max(0, -exponent)


def significant_figures(value: Decimal) -> int:
    normalized = value.normalize()
    if normalized == 0:
        return 0
    digits = normalized.as_tuple().digits
    return len(digits)


def decimal_to_wire(value: Decimal) -> str:
    """Plain decimal string without exponent notation or trailing zeros."""
    return format(value.normalize(), "f")


def _is_positive_finite(value: Decimal | None) -> bool:
    return value is not None and value.is_finite() and value > 0


def evaluate_order_risk(inp: OrderRiskInput) -> RiskReport:
    checks: list[RiskCheck] = []

    def add(code: str, label: str, passed: bool, detail: str) -> None:
        checks.append(RiskCheck(code=code, label=label, passed=bool(passed), detail=detail))

    add(
        "wallet_verified",
        "Wallet link verified",
        inp.wallet_verified,
        (
            "Address ownership was proven with a signed single-use challenge."
            if inp.wallet_verified
            else "Wallet link is revoked or not verified for this user."
        ),
    )
    add(
        "network_guard",
        "Network permitted by execution guard",
        inp.network_allowed,
        (
            "Venue and network are allowed by the execution guard."
            if inp.network_allowed
            else "Network is blocked by the execution guard."
        ),
    )

    if inp.asset is None:
        add(
            "asset_listed",
            "Asset listed on venue",
            False,
            inp.asset_error or "Symbol is not listed on the selected venue.",
        )
        add(
            "price_positive",
            "Limit price positive",
            _is_positive_finite(inp.limit_price),
            (
                f"Limit price {decimal_to_wire(inp.limit_price)} is positive."
                if _is_positive_finite(inp.limit_price)
                else "Limit price must be a positive number."
            ),
        )
        first = next(check for check in checks if not check.passed)
        return RiskReport(
            passed=False,
            checks=checks,
            rejection_code=first.code,
            rejection_message=first.detail,
        )

    asset = inp.asset
    max_price_decimals = max(0, PERP_MAX_DECIMALS - asset.sz_decimals)

    # Size checks -----------------------------------------------------------
    size = inp.size
    size_ok = _is_positive_finite(size)
    if size is None:
        size_detail = "Order size could not be computed from the requested notional and limit price."
    elif size_ok:
        size_detail = (
            f"Size {decimal_to_wire(size)} is positive with "
            f"{decimal_places(size)} decimal place(s); {asset.name} allows {asset.sz_decimals}."
        )
    else:
        size_detail = "Order size rounds down to zero at this limit price and precision."
    add("size_positive", "Size positive", size_ok, size_detail)

    if size is None:
        size_precision_ok = False
        size_precision_detail = "No size available to check against venue precision."
    else:
        places = decimal_places(size)
        size_precision_ok = places <= asset.sz_decimals
        size_precision_detail = (
            f"Size {decimal_to_wire(size)} has {places} decimal place(s); "
            f"{asset.name} allows at most {asset.sz_decimals} (szDecimals={asset.sz_decimals})."
        )
    add("size_precision", "Size precision", size_precision_ok, size_precision_detail)

    # Price checks ----------------------------------------------------------
    price_ok = _is_positive_finite(inp.limit_price)
    add(
        "price_positive",
        "Limit price positive",
        price_ok,
        (
            f"Limit price {decimal_to_wire(inp.limit_price)} is positive."
            if price_ok
            else "Limit price must be a positive finite number."
        ),
    )

    if not price_ok:
        price_precision_ok = False
        price_precision_detail = "Limit price must be positive before precision can be checked."
    else:
        places = decimal_places(inp.limit_price)
        is_integer = inp.limit_price == inp.limit_price.to_integral_value()
        sig_figs = significant_figures(inp.limit_price)
        if places > max_price_decimals:
            price_precision_ok = False
            price_precision_detail = (
                f"Price {decimal_to_wire(inp.limit_price)} has {places} decimal place(s); "
                f"{asset.name} allows at most {max_price_decimals} "
                f"(6 - szDecimals {asset.sz_decimals})."
            )
        elif not is_integer and sig_figs > MAX_PRICE_SIG_FIGS:
            price_precision_ok = False
            price_precision_detail = (
                f"Price {decimal_to_wire(inp.limit_price)} has {sig_figs} significant figures; "
                f"non-integer perp prices allow at most {MAX_PRICE_SIG_FIGS}."
            )
        else:
            price_precision_ok = True
            price_precision_detail = (
                f"Price {decimal_to_wire(inp.limit_price)} satisfies {asset.name} rules "
                f"(≤{MAX_PRICE_SIG_FIGS} significant figures, ≤{max_price_decimals} decimals)."
            )
    add("price_precision", "Price precision", price_precision_ok, price_precision_detail)

    # Notional checks -------------------------------------------------------
    notional = inp.notional_usd
    min_ok = notional is not None and notional >= MIN_TESTNET_NOTIONAL_USD
    if notional is None:
        min_detail = "Notional is unavailable because size could not be computed."
    elif min_ok:
        min_detail = f"Notional ${decimal_to_wire(notional)} meets the $10 venue minimum."
    else:
        min_detail = f"Notional ${decimal_to_wire(notional)} is below the $10.00 minimum order value."
    add("min_notional", "Minimum notional ($10)", min_ok, min_detail)

    cap_label = "Mainnet notional cap" if inp.network == "mainnet" else "Testnet notional cap"
    cap_ok = notional is not None and notional <= inp.max_notional_usd
    if notional is None:
        cap_detail = "Notional is unavailable because size could not be computed."
    elif cap_ok:
        cap_detail = (
            f"Notional ${decimal_to_wire(notional)} is within the {inp.network} safety cap "
            f"${decimal_to_wire(inp.max_notional_usd)}."
        )
    else:
        cap_detail = (
            f"Notional ${decimal_to_wire(notional)} exceeds the {inp.network} safety cap "
            f"${decimal_to_wire(inp.max_notional_usd)}."
        )
    add("notional_cap", cap_label, cap_ok, cap_detail)

    # A market order is an IOC limit at the user's worst acceptable price.
    # Validate that price against a *server-fetched* mid so a stale or
    # manipulated browser quote cannot widen slippage arbitrarily.
    if inp.market_order:
        if inp.reference_error:
            slippage_ok = False
            slippage_detail = f"Venue mid unavailable: {inp.reference_error}"
        elif inp.reference_mid is None or inp.reference_mid <= 0:
            slippage_ok = False
            slippage_detail = "A positive venue mid is required to bound market-order slippage."
        else:
            mid = inp.reference_mid
            if inp.side == "buy":
                deviation = (inp.limit_price - mid) / mid * Decimal(10000)
                marketable = inp.limit_price >= mid
            else:
                deviation = (mid - inp.limit_price) / mid * Decimal(10000)
                marketable = inp.limit_price <= mid
            slippage_ok = marketable and deviation <= inp.max_slippage_bps
            slippage_detail = (
                f"Worst price {decimal_to_wire(inp.limit_price)} vs venue mid {decimal_to_wire(mid)} "
                f"= {decimal_to_wire(deviation.quantize(Decimal('0.01')))} bps "
                f"({'within' if slippage_ok else 'outside'} the "
                f"{decimal_to_wire(inp.max_slippage_bps)} bps bound"
                f"{'' if marketable else '; price is not marketable'})."
            )
        add("market_slippage", "Market-order slippage bound", slippage_ok, slippage_detail)

    # Real-money orders additionally require enough free margin on the
    # signed-in owner's actual venue account. The check fails closed when the
    # account state cannot be read.
    if inp.network == "mainnet":
        if inp.account_state_error:
            margin_ok = False
            margin_detail = f"Venue account state unavailable: {inp.account_state_error}"
        elif inp.available_margin_usd is None or inp.required_margin_usd is None:
            margin_ok = False
            margin_detail = "Available or required margin could not be computed."
        else:
            margin_ok = inp.available_margin_usd >= inp.required_margin_usd
            margin_detail = (
                f"Available margin ${decimal_to_wire(inp.available_margin_usd)} "
                f"{'covers' if margin_ok else 'is below'} the required "
                f"${decimal_to_wire(inp.required_margin_usd)} for this order."
            )
        add("account_margin", "Mainnet account margin", margin_ok, margin_detail)

    # Leverage is a preview/risk input; the order action itself does not change
    # the account's leverage setting on Hyperliquid.
    if inp.leverage is None:
        leverage_ok = True
        leverage_detail = "No leverage request; venue account leverage is unchanged by this order action."
    else:
        leverage_ok = inp.leverage <= Decimal(asset.max_leverage)
        leverage_detail = (
            f"Requested leverage {decimal_to_wire(inp.leverage)}× is within "
            f"{asset.name} max leverage {asset.max_leverage}×. Margin preview only; "
            f"venue account leverage is not changed by this order action."
            if leverage_ok
            else f"Requested leverage {decimal_to_wire(inp.leverage)}× exceeds "
            f"{asset.name} max leverage {asset.max_leverage}×."
        )
    add("leverage_within_venue", "Leverage within venue maximum", leverage_ok, leverage_detail)

    first_failed = next((check for check in checks if not check.passed), None)
    return RiskReport(
        passed=first_failed is None,
        checks=checks,
        rejection_code=first_failed.code if first_failed else None,
        rejection_message=first_failed.detail if first_failed else None,
    )


def venue_price(value: Decimal, sz_decimals: int) -> Decimal:
    """Round a price to Hyperliquid's tick rules for a perpetual asset.

    Prices may have at most ``6 - szDecimals`` decimal places and, unless they
    are integers, at most 5 significant figures. Integer prices are always
    allowed regardless of significant figures.
    """
    max_decimals = max(0, PERP_MAX_DECIMALS - sz_decimals)
    quantum = Decimal(1).scaleb(-max_decimals)
    rounded = value.quantize(quantum, rounding=ROUND_HALF_UP)
    if rounded <= 0:
        return rounded
    if rounded != rounded.to_integral_value():
        exponent = rounded.adjusted()
        significant_quantum = Decimal(1).scaleb(exponent - (MAX_PRICE_SIG_FIGS - 1))
        rounded = rounded.quantize(significant_quantum, rounding=ROUND_HALF_UP)
        rounded = rounded.quantize(quantum, rounding=ROUND_HALF_UP)
    return rounded


def trigger_guard_price(trigger_px: Decimal, side: str, sz_decimals: int) -> Decimal:
    """Worst acceptable execution price for a market-on-trigger order.

    A closing sell accepts up to 10% below the trigger; a closing buy accepts
    up to 10% above it. This mirrors the venue's market TP/SL slippage bound
    and gives the wallet an explicit limit price to sign.
    """
    adjustment = TRIGGER_GUARD_BPS / Decimal(10000)
    factor = Decimal(1) + adjustment if side == "buy" else Decimal(1) - adjustment
    return venue_price(trigger_px * factor, sz_decimals)


def _price_precision(price: Decimal, asset: PerpAsset) -> tuple[bool, str]:
    max_price_decimals = max(0, PERP_MAX_DECIMALS - asset.sz_decimals)
    places = decimal_places(price)
    is_integer = price == price.to_integral_value()
    sig_figs = significant_figures(price)
    if places > max_price_decimals:
        return (
            False,
            f"Price {decimal_to_wire(price)} has {places} decimal place(s); "
            f"{asset.name} allows at most {max_price_decimals} "
            f"(6 - szDecimals {asset.sz_decimals}).",
        )
    if not is_integer and sig_figs > MAX_PRICE_SIG_FIGS:
        return (
            False,
            f"Price {decimal_to_wire(price)} has {sig_figs} significant figures; "
            f"non-integer perp prices allow at most {MAX_PRICE_SIG_FIGS}.",
        )
    return (
        True,
        f"Price {decimal_to_wire(price)} satisfies {asset.name} rules "
        f"(≤{MAX_PRICE_SIG_FIGS} significant figures, ≤{max_price_decimals} decimals).",
    )


@dataclass(frozen=True)
class TriggerRiskInput:
    asset: PerpAsset | None
    size: Decimal | None
    trigger_px: Decimal
    trigger_kind: str
    execution_price: Decimal | None
    side: str
    reduce_only: bool
    position_szi: Decimal | None
    position_error: str | None
    reference_mark: Decimal | None
    reference_error: str | None
    max_notional_usd: Decimal
    wallet_verified: bool
    network_allowed: bool
    asset_error: str | None = None
    network: str = "testnet"


def evaluate_trigger_risk(inp: TriggerRiskInput) -> RiskReport:
    """Deterministic pre-signature checks for a reduce-only TP/SL trigger."""
    checks: list[RiskCheck] = []

    def add(code: str, label: str, passed: bool, detail: str) -> None:
        checks.append(RiskCheck(code=code, label=label, passed=bool(passed), detail=detail))

    add(
        "wallet_verified",
        "Wallet link verified",
        inp.wallet_verified,
        (
            "Address ownership was proven with a signed single-use challenge."
            if inp.wallet_verified
            else "Wallet link is revoked or not verified for this user."
        ),
    )
    add(
        "network_guard",
        "Network permitted by execution guard",
        inp.network_allowed,
        (
            "Venue and network are allowed by the execution guard."
            if inp.network_allowed
            else "Network is blocked by the execution guard."
        ),
    )

    trigger_positive = _is_positive_finite(inp.trigger_px)
    if inp.asset is None:
        add(
            "asset_listed",
            "Asset listed on venue",
            False,
            inp.asset_error or "Symbol is not listed on the selected venue.",
        )
        add(
            "trigger_price_positive",
            "Trigger price positive",
            trigger_positive,
            (
                f"Trigger price {decimal_to_wire(inp.trigger_px)} is positive."
                if trigger_positive
                else "Trigger price must be a positive number."
            ),
        )
        first = next(check for check in checks if not check.passed)
        return RiskReport(
            passed=False,
            checks=checks,
            rejection_code=first.code,
            rejection_message=first.detail,
        )

    asset = inp.asset

    add(
        "trigger_price_positive",
        "Trigger price positive",
        trigger_positive,
        (
            f"Trigger price {decimal_to_wire(inp.trigger_px)} is positive."
            if trigger_positive
            else "Trigger price must be a positive finite number."
        ),
    )
    if trigger_positive:
        trigger_precision_ok, trigger_precision_detail = _price_precision(inp.trigger_px, asset)
    else:
        trigger_precision_ok, trigger_precision_detail = (
            False,
            "Trigger price must be positive before precision can be checked.",
        )
    add(
        "trigger_price_precision",
        "Trigger price precision",
        trigger_precision_ok,
        trigger_precision_detail,
    )

    size = inp.size
    size_ok = _is_positive_finite(size)
    if size is None:
        size_detail = "Trigger size is unavailable; provide an explicit base-asset size."
    elif size_ok:
        size_detail = (
            f"Size {decimal_to_wire(size)} is positive with "
            f"{decimal_places(size)} decimal place(s); {asset.name} allows {asset.sz_decimals}."
        )
    else:
        size_detail = "Trigger size must be a positive finite number."
    add("size_positive", "Size positive", size_ok, size_detail)

    if size is None:
        size_precision_ok = False
        size_precision_detail = "No size available to check against venue precision."
    else:
        places = decimal_places(size)
        size_precision_ok = places <= asset.sz_decimals
        size_precision_detail = (
            f"Size {decimal_to_wire(size)} has {places} decimal place(s); "
            f"{asset.name} allows at most {asset.sz_decimals} (szDecimals={asset.sz_decimals})."
        )
    add("size_precision", "Size precision", size_precision_ok, size_precision_detail)

    add(
        "reduce_only",
        "Trigger is reduce-only",
        inp.reduce_only,
        (
            "A trigger order can only close or reduce an existing position."
            if inp.reduce_only
            else "Trigger orders must be reduce-only; they cannot open exposure."
        ),
    )

    execution = inp.execution_price
    execution_positive = _is_positive_finite(execution)
    add(
        "execution_price_positive",
        "Worst-fill guard positive",
        execution_positive,
        (
            f"Worst-fill guard price {decimal_to_wire(execution)} is positive."
            if execution_positive and execution is not None
            else "Worst-fill guard price must be a positive finite number."
        ),
    )
    if execution_positive and execution is not None:
        execution_precision_ok, execution_precision_detail = _price_precision(execution, asset)
    else:
        execution_precision_ok, execution_precision_detail = (
            False,
            "Worst-fill guard price must be positive before precision can be checked.",
        )
    add(
        "execution_price_precision",
        "Worst-fill guard precision",
        execution_precision_ok,
        execution_precision_detail,
    )

    szi = inp.position_szi
    position_ok = inp.position_error is None and szi is not None and szi != 0
    if inp.position_error:
        position_detail = f"Venue position unavailable: {inp.position_error}"
    elif szi is None:
        position_detail = "Venue position could not be determined."
    elif szi == 0:
        position_detail = f"No open {asset.name} position on this wallet and network."
    else:
        position_detail = (
            f"Open {asset.name} {'long' if szi > 0 else 'short'} position of {decimal_to_wire(abs(szi))}."
        )
    add("position_exists", "Open position to reduce", position_ok, position_detail)

    if not position_ok or szi is None:
        add(
            "position_side",
            "Order side closes the position",
            False,
            "An open position is required before a closing side can be checked.",
        )
        add(
            "size_within_position",
            "Size within existing position",
            False,
            "An open position is required before size can be compared with it.",
        )
    else:
        expected_side = "sell" if szi > 0 else "buy"
        side_ok = inp.side == expected_side
        add(
            "position_side",
            "Order side closes the position",
            side_ok,
            (
                f"Side {inp.side} closes the existing {'long' if szi > 0 else 'short'} position."
                if side_ok
                else f"A {'long' if szi > 0 else 'short'} position must be closed with side "
                f"'{expected_side}', not '{inp.side}'."
            ),
        )
        within = size is not None and _is_positive_finite(size) and size <= abs(szi)
        add(
            "size_within_position",
            "Size within existing position",
            within,
            (
                f"Size {decimal_to_wire(size)} {asset.name} is within the existing "
                f"{decimal_to_wire(abs(szi))} position."
                if within and size is not None
                else f"Size {decimal_to_wire(size) if size is not None else '—'} exceeds the existing "
                f"{decimal_to_wire(abs(szi))} position; reduce-only triggers cannot exceed it."
            ),
        )

    mark = inp.reference_mark
    mark_ok = inp.reference_error is None and _is_positive_finite(mark)
    if inp.reference_error:
        reference_detail = f"Venue mark price unavailable: {inp.reference_error}"
    elif not mark_ok or mark is None:
        reference_detail = "A positive venue mark price is required to place a trigger."
    else:
        reference_detail = f"Venue mark price {decimal_to_wire(mark)} (trigger reference)."
    add("trigger_reference", "Venue mark reference", mark_ok, reference_detail)

    if not position_ok or szi is None or not mark_ok or mark is None:
        add(
            "trigger_side",
            "Trigger side of mark price",
            False,
            "An open position and a venue mark price are required to check trigger direction.",
        )
    else:
        is_long = szi > 0
        kind_label = "Stop-loss" if inp.trigger_kind == "sl" else "Take-profit"
        if inp.trigger_kind == "sl":
            side_ok = inp.trigger_px < mark if is_long else inp.trigger_px > mark
            relation = "below" if is_long else "above"
        else:
            side_ok = inp.trigger_px > mark if is_long else inp.trigger_px < mark
            relation = "above" if is_long else "below"
        add(
            "trigger_side",
            "Trigger side of mark price",
            side_ok,
            (
                f"{kind_label} for a {'long' if is_long else 'short'} must trigger {relation} "
                f"the venue mark {decimal_to_wire(mark)}; "
                f"trigger {decimal_to_wire(inp.trigger_px)} is "
                f"{'correct' if side_ok else 'on the wrong side'}."
            ),
        )

    buy_side = inp.side == "buy"
    guard_exists = execution is not None and _is_positive_finite(execution)
    guard_side_ok = bool(
        guard_exists
        and execution is not None
        and (execution > inp.trigger_px if buy_side else execution < inp.trigger_px)
    )
    add(
        "trigger_guard_direction",
        "Worst-fill guard direction",
        guard_side_ok,
        (
            f"Worst-fill guard {decimal_to_wire(execution) if execution is not None else '—'} is "
            f"{'above' if buy_side else 'below'} the trigger "
            f"{decimal_to_wire(inp.trigger_px)} (10% market-on-trigger guard)."
            if guard_side_ok and execution is not None
            else "Worst-fill guard must sit beyond the trigger in the execution direction."
        ),
    )

    notional: Decimal | None = None
    if size is not None and _is_positive_finite(size) and trigger_positive:
        notional = (size * inp.trigger_px).quantize(Decimal("0.00000001"), rounding=ROUND_HALF_UP)
    min_ok = notional is not None and notional >= MIN_TESTNET_NOTIONAL_USD
    if notional is None:
        min_detail = "Trigger notional is unavailable because size or trigger price is invalid."
    elif min_ok:
        min_detail = f"Trigger notional ${decimal_to_wire(notional)} meets the $10 venue minimum."
    else:
        min_detail = f"Trigger notional ${decimal_to_wire(notional)} is below the $10.00 minimum order value."
    add("min_notional", "Minimum notional ($10)", min_ok, min_detail)

    cap_ok = notional is not None and notional <= inp.max_notional_usd
    closing_only = bool(
        inp.reduce_only
        and position_ok
        and szi is not None
        and size is not None
        and _is_positive_finite(size)
        and size <= abs(szi)
    )
    label = "Mainnet notional cap" if inp.network == "mainnet" else "Testnet notional cap"
    if notional is None:
        cap_detail = "Trigger notional is unavailable because size or trigger price is invalid."
    elif cap_ok:
        cap_detail = (
            f"Trigger notional ${decimal_to_wire(notional)} is within the {inp.network} safety cap "
            f"${decimal_to_wire(inp.max_notional_usd)}."
        )
    elif closing_only:
        # A reduce-only trigger bounded by the existing position adds no
        # exposure; blocking full-position protection because its value
        # exceeds the new-order cap would leave the position unprotected.
        cap_ok = True
        cap_detail = (
            f"Reduce-only trigger notional ${decimal_to_wire(notional)} exceeds the {inp.network} "
            f"new-order cap ${decimal_to_wire(inp.max_notional_usd)} but only closes existing "
            "position exposure and adds no new exposure."
        )
    else:
        cap_detail = (
            f"Trigger notional ${decimal_to_wire(notional)} exceeds the {inp.network} safety cap "
            f"${decimal_to_wire(inp.max_notional_usd)}."
        )
    add("notional_cap", label, cap_ok, cap_detail)

    first_failed = next((check for check in checks if not check.passed), None)
    return RiskReport(
        passed=first_failed is None,
        checks=checks,
        rejection_code=first_failed.code if first_failed else None,
        rejection_message=first_failed.detail if first_failed else None,
    )
