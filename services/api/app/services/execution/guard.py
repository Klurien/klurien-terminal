"""Execution capability declaration and hard mainnet feature lock.

Six concerns stay separate in this package:

1. wallet connectivity  -> ``wallets.py`` (public address ownership proof)
2. authentication       -> existing sessions / API keys (never used for signing)
3. transaction authorization -> user's wallet signs typed data in the browser
4. execution infrastructure  -> ``adapters.py`` / ``hyperliquid.py`` (testnet)
5. account intelligence      -> public read-only account endpoints
6. execution interface       -> API routes and the Trade/Wallet UI

Mainnet real-money submission is not a configuration toggle. It is locked in
code here and by the ``order_intents.network = 'testnet'`` database constraint.
Unlocking it requires a reviewed code change, completion of the gates below,
and a forward migration.
"""

from __future__ import annotations

from typing import Any

from app.config import settings
from app.services.auth import api_error

# Code-level gate. No environment variable can make this True.
MAINNET_EXECUTION_APPROVED = False

MAINNET_REVIEW_GATES: tuple[dict[str, str], ...] = (
    {
        "id": "legal_regulatory_review",
        "status": "pending",
        "label": "Legal & regulatory perimeter review",
        "detail": (
            "Counsel review of licensing perimeter, non-custodial software-provider analysis, "
            "sanctions/AML controls, jurisdictional restrictions and fee disclosures."
        ),
    },
    {
        "id": "independent_security_audit",
        "status": "pending",
        "label": "Independent security audit",
        "detail": (
            "Audit of wallet-linking, session/CSRF protections, signing prompts, dependency "
            "supply chain, nonce/replay handling and backend authorization."
        ),
    },
    {
        "id": "transaction_authorization_review",
        "status": "pending",
        "label": "Transaction authorization review",
        "detail": (
            "Review that each wallet prompt is bound to an immutable user-visible intent, "
            "with replay, expiry, signer-mismatch and smart-contract-wallet handling defined."
        ),
    },
    {
        "id": "operational_readiness",
        "status": "pending",
        "label": "Operational readiness",
        "detail": (
            "Monitoring, kill switch, incident response, reconciliation, support escalation "
            "and tested mainnet deployment runbook."
        ),
    },
    {
        "id": "venue_commercial_terms",
        "status": "pending",
        "label": "Venue and commercial terms",
        "detail": (
            "Confirm Hyperliquid API/builder terms, fee treatment, data licensing and "
            "user disclosures before routing real-money orders."
        ),
    },
)

VENUES: dict[str, dict[str, Any]] = {
    "hyperliquid": {
        "name": "Hyperliquid",
        "networks": ("testnet", "mainnet"),
        "account_model": "self-custody L1 account; wallet signs EIP-712 L1 actions",
    },
}


def assert_execution_allowed(venue: str, network: str) -> None:
    """Reject unsupported venues and always lock mainnet real-money execution."""
    if venue not in VENUES:
        raise api_error(422, "unsupported_venue", f"Venue '{venue}' is not supported.")
    if network == "mainnet":
        # Deliberately independent of settings: there is no env flag to bypass.
        raise api_error(
            403,
            "mainnet_execution_locked",
            "Real-money mainnet execution is locked pending legal, security and operational "
            "review gates. Testnet workflows are available.",
        )
    if network != "testnet":
        raise api_error(422, "unsupported_network", f"Network '{network}' is not supported.")
    if not settings.execution_testnet_enabled:
        raise api_error(
            403,
            "testnet_execution_disabled",
            "Testnet execution is disabled in this deployment.",
        )


def execution_capabilities() -> dict[str, Any]:
    """Public capability declaration consumed by the terminal UI."""
    testnet_enabled = bool(settings.execution_testnet_enabled)
    return {
        "custody": "non_custodial",
        "stores_private_keys": False,
        "server_can_sign": False,
        "signing": {
            "model": "user_wallet_only",
            "standard": "EIP-712 typed data / EIP-191 ownership proof",
            "agent_keys": "not_used_in_testnet_workflow",
        },
        "networks": [
            {
                "id": "testnet",
                "label": "Testnet",
                "enabled": testnet_enabled,
                "reason": None if testnet_enabled else "Disabled by deployment setting.",
                "venues": ["hyperliquid"],
            },
            {
                "id": "mainnet",
                "label": "Mainnet",
                "enabled": False,
                "reason": (
                    "Real-money mainnet execution is hard-locked in code pending review gates. "
                    "No configuration setting can enable it."
                ),
                "venues": [],
                "gates": [dict(gate) for gate in MAINNET_REVIEW_GATES],
            },
        ],
        "venues": [
            {
                "id": "hyperliquid",
                "name": "Hyperliquid",
                "venue_type": "decentralized perpetuals venue (onchain L1 order book)",
                "custody_note": (
                    "Funds remain in the user's Hyperliquid account controlled by their wallet. "
                    "Klurien never holds customer funds or keys."
                ),
                "networks": {
                    "testnet": {
                        "enabled": testnet_enabled,
                        "endpoint": settings.execution_hyperliquid_testnet_url,
                        "participant": "Hyperliquid testnet",
                        "account_requirement": (
                            "An existing funded Hyperliquid testnet account is required. "
                            "The official faucet requires a mainnet deposit with the same address."
                        ),
                        "faucet_url": "https://app.hyperliquid-testnet.xyz/drip",
                        "signing_mode": "direct_wallet_l1_action",
                        "sdk": "@nktkas/hyperliquid",
                    },
                    "mainnet": {
                        "enabled": False,
                        "endpoint": None,
                        "wired": False,
                    },
                },
            }
        ],
        "order_types": ["limit"],
        "time_in_force": ["Gtc", "Ioc", "Alo"],
        "risk_limits": {
            "testnet_max_notional_usd": float(settings.execution_testnet_max_notional_usd),
            "min_notional_usd": 10.0,
            "intent_ttl_s": settings.execution_intent_ttl_s,
            "leverage_note": (
                "Leverage is a margin-preview input; the order action does not change venue leverage."
            ),
        },
        "guard": {
            "mainnet_approved": MAINNET_EXECUTION_APPROVED,
            "config_can_unlock_mainnet": False,
            "database_constraint": "order_intents.network = 'testnet'",
            "reference": "docs/12-execution-architecture.md",
        },
        "disclosures": [
            "Klurien never asks for seed phrases or private keys.",
            "Wallet linking is a signature-based ownership proof, not a transaction authorization.",
            "Every order is previewed as an immutable intent and must be signed in the user's wallet.",
            "Testnet orders use mock funds and are not real-money trades.",
        ],
    }
