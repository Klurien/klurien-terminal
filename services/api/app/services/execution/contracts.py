"""Typed contracts shared by execution adapters, risk checks and routes."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Protocol


class VenueAdapterError(Exception):
    """Structured failure from an execution venue adapter."""

    def __init__(
        self,
        code: str,
        message: str,
        status_code: int = 502,
        detail: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code
        self.detail = detail or {}


@dataclass(frozen=True)
class PerpAsset:
    """Perpetual contract metadata resolved from a venue's public metadata."""

    name: str
    index: int
    sz_decimals: int
    max_leverage: int
    margin_table_id: int | None = None


@dataclass(frozen=True)
class RiskCheck:
    code: str
    label: str
    passed: bool
    detail: str


@dataclass(frozen=True)
class RiskReport:
    passed: bool
    checks: list[RiskCheck]
    rejection_code: str | None = None
    rejection_message: str | None = None

    def as_dicts(self) -> list[dict[str, Any]]:
        return [
            {
                "code": check.code,
                "label": check.label,
                "passed": check.passed,
                "detail": check.detail,
            }
            for check in self.checks
        ]


@dataclass(frozen=True)
class VenueOrderStatus:
    """Result of reconciling an order against the venue's public info endpoint."""

    status: str
    oid: int | None
    raw: dict[str, Any]
    retrieved_at: datetime
    source: str = "POST /info {type: orderStatus}"
    cloid: str | None = None
    # Partial-fill visibility from the venue's open-order record.
    remaining_size: str | None = None
    original_size: str | None = None
    filled_size: str | None = None


@dataclass
class VenueAssetMetadata:
    asset: PerpAsset
    raw_entry: dict[str, Any]
    retrieved_at: datetime
    endpoint: str
    universe_size: int
    source: str = "POST /info {type: meta}"
    extra: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class VenueMid:
    """Public reference mid read from a venue info endpoint (never an order)."""

    asset: str
    mid: str
    retrieved_at: datetime
    source: str = 'POST /info {type: "allMids"}'


@dataclass(frozen=True)
class VenueMark:
    """Public venue mark price used by trigger orders (never an order)."""

    asset: str
    mark: str
    retrieved_at: datetime
    source: str = 'POST /info {type: "metaAndAssetCtxs"}'


class VenueAdapter(Protocol):
    """Minimal execution adapter boundary.

    Adapters only read public venue metadata and reconcile order status. They
    never sign, never hold keys and cannot submit transactions: the wallet
    signature and submission happen in the user's browser through the venue SDK.
    """

    venue: str
    network: str

    def perp_asset(self, symbol: str) -> VenueAssetMetadata: ...

    def mid(self, symbol: str) -> VenueMid: ...

    def mark(self, symbol: str) -> VenueMark: ...

    def order_status(self, wallet_address: str, cloid: str, oid: int | None = None) -> VenueOrderStatus: ...
