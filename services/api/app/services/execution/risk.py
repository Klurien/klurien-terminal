"""Deterministic pre-signature risk checks for testnet order intents."""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal

from app.services.execution.contracts import PerpAsset, RiskCheck, RiskReport

# Hyperliquid tick/lot rules for perpetuals (official docs, tick-and-lot-size):
# - prices: up to 5 significant figures, max decimals = 6 - szDecimals
# - integer prices are always allowed regardless of significant figures
# - sizes: rounded to the asset's szDecimals
# - minimum order value: $10
MIN_TESTNET_NOTIONAL_USD = Decimal("10")
MAX_PRICE_SIG_FIGS = 5
PERP_MAX_DECIMALS = 6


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
