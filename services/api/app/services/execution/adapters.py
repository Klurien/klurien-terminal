"""Venue adapter registry.

Only the Hyperliquid testnet adapter exists. There is intentionally no mainnet
adapter wired in the codebase while review gates are pending.
"""

from __future__ import annotations

from app.services.execution.contracts import VenueAdapter, VenueAdapterError
from app.services.execution.hyperliquid import HyperliquidTestnetAdapter


def get_adapter(venue: str, network: str) -> VenueAdapter:
    if venue == "hyperliquid" and network == "testnet":
        return HyperliquidTestnetAdapter()
    if network == "mainnet":
        raise VenueAdapterError(
            "mainnet_not_wired",
            "No mainnet execution adapter is wired while review gates are pending.",
            403,
        )
    raise VenueAdapterError(
        "unsupported_venue",
        f"No execution adapter is wired for venue='{venue}', network='{network}'.",
        422,
    )
