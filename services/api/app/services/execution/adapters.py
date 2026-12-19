"""Venue adapter registry.

The Hyperliquid adapter is read-only and available for both networks. Whether
an order may be *executed* on a network is decided by ``guard.py`` before an
adapter is ever resolved for an execution route; public market reads do not
grant execution authority.
"""

from __future__ import annotations

from app.services.execution.contracts import VenueAdapter, VenueAdapterError
from app.services.execution.hyperliquid import SUPPORTED_NETWORKS, HyperliquidAdapter


def get_adapter(venue: str, network: str) -> VenueAdapter:
    if venue == "hyperliquid":
        if network not in SUPPORTED_NETWORKS:
            raise VenueAdapterError(
                "unsupported_network",
                f"Network '{network}' is not supported.",
                422,
            )
        return HyperliquidAdapter(network)
    raise VenueAdapterError(
        "unsupported_venue",
        f"No execution adapter is wired for venue='{venue}', network='{network}'.",
        422,
    )
