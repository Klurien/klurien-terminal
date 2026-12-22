"""Execution capability declaration and mainnet authorization gate.

Six concerns stay separate in this package:

1. wallet connectivity  -> ``wallets.py`` (public address ownership proof)
2. authentication       -> existing sessions / API keys (never used for signing)
3. transaction authorization -> user's wallet signs typed data in the browser
4. execution infrastructure  -> ``adapters.py`` / ``hyperliquid.py`` (read-only, both networks)
5. account intelligence      -> public read-only account endpoints
6. execution interface       -> API routes and the Trade/Wallet UI

Mainnet real-money submission is not a configuration toggle. It requires an
explicit, audited per-user owner authorization stored in the database
(``mainnet_authorizations``); an environment variable can only *disable* it.
Mainnet also remains bounded by the review gates below, which are external
processes rather than code.
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import settings
from app.models import MainnetAuthorization, User
from app.services.auth import api_error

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


def active_mainnet_authorization(db: Session, user: User) -> MainnetAuthorization | None:
    """Return the caller's active mainnet authorization, if any."""
    return db.execute(
        select(MainnetAuthorization)
        .where(
            MainnetAuthorization.user_id == user.id,
            MainnetAuthorization.revoked_at.is_(None),
        )
        .order_by(MainnetAuthorization.authorized_at.desc())
        .limit(1)
    ).scalar_one_or_none()


def assert_execution_allowed(
    venue: str,
    network: str,
    *,
    db: Session | None = None,
    user: User | None = None,
) -> None:
    """Reject unsupported venues and enforce network execution gates.

    Mainnet requires an active per-user owner authorization. There is no
    environment flag that grants it; ``EXECUTION_MAINNET_ENABLED`` can only
    turn an already-authorized deployment off.
    """
    if venue not in VENUES:
        raise api_error(422, "unsupported_venue", f"Venue '{venue}' is not supported.")
    if network == "mainnet":
        if not settings.execution_mainnet_enabled:
            raise api_error(
                403,
                "mainnet_execution_disabled",
                "Mainnet execution is disabled by the deployment kill switch.",
            )
        if db is None or user is None or active_mainnet_authorization(db, user) is None:
            raise api_error(
                403,
                "mainnet_execution_locked",
                "Real-money mainnet execution requires an explicit owner authorization "
                "recorded for your account. Testnet workflows remain available.",
            )
        return
    if network != "testnet":
        raise api_error(422, "unsupported_network", f"Network '{network}' is not supported.")
    if not settings.execution_testnet_enabled:
        raise api_error(
            403,
            "testnet_execution_disabled",
            "Testnet execution is disabled in this deployment.",
        )


def execution_capabilities() -> dict[str, Any]:
    """Public capability declaration consumed by the terminal UI.

    Mainnet is never reported as enabled anonymously. A signed-in owner with an
    active authorization sees the real state through
    ``GET /api/v1/execution/mainnet-authorization``.
    """
    testnet_enabled = bool(settings.execution_testnet_enabled)
    mainnet_switch = bool(settings.execution_mainnet_enabled)
    return {
        "custody": "non_custodial",
        "stores_private_keys": False,
        "server_can_sign": False,
        "signing": {
            "model": "user_wallet_only",
            "standard": "EIP-712 typed data / EIP-191 ownership proof",
            "agent_keys": "not_used",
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
                "available_with_authorization": mainnet_switch,
                "authorization_required": True,
                "reason": (
                    "Real-money mainnet execution requires an explicit per-user owner "
                    "authorization. There is no configuration setting that grants it."
                    if mainnet_switch
                    else "Mainnet execution is disabled by the deployment kill switch."
                ),
                "venues": ["hyperliquid"] if mainnet_switch else [],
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
                        "available_with_authorization": mainnet_switch,
                        "endpoint": (settings.execution_hyperliquid_mainnet_url if mainnet_switch else None),
                        "wired": True,
                        "signing_mode": "direct_wallet_l1_action",
                        "sdk": "@nktkas/hyperliquid",
                    },
                },
            }
        ],
        "order_types": ["limit", "market", "trigger"],
        "time_in_force": ["Gtc", "Ioc", "Alo"],
        "risk_limits": {
            "testnet_max_notional_usd": float(settings.execution_testnet_max_notional_usd),
            "mainnet_max_notional_usd": float(settings.execution_mainnet_max_notional_usd),
            "min_notional_usd": 10.0,
            "intent_ttl_s": settings.execution_intent_ttl_s,
            "leverage_note": (
                "Leverage is a margin-preview input; setting venue leverage is a separate "
                "wallet-signed action."
            ),
        },
        "guard": {
            "mainnet_authorization_model": "explicit_per_user_owner_authorization",
            "config_can_unlock_mainnet": False,
            "deployment_kill_switch": "EXECUTION_MAINNET_ENABLED (disable only)",
            "database_constraint": "order_intents.network IN ('testnet','mainnet')",
            "authorization_table": "mainnet_authorizations",
            "reference": "docs/12-execution-architecture.md",
        },
        "disclosures": [
            "Klurien never asks for seed phrases or private keys.",
            "Wallet linking is a signature-based ownership proof, not a transaction authorization.",
            "Every order is previewed as an immutable intent and must be signed in the user's wallet.",
            "Testnet orders use mock funds and are not real-money trades.",
            "Mainnet orders move real funds and require an explicit owner authorization.",
        ],
    }
