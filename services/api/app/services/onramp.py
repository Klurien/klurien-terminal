"""Fiat-to-crypto on-ramp (Coinbase Onramp, hosted checkout).

Non-custodial by construction: Klurien asks Coinbase for a single-use checkout
URL that delivers purchased crypto directly to the user's own wallet address.
Klurien never sees card details or wallet keys, never holds funds, and never
signs or submits transfers. The provider API key stays server-side.

Configuration: CDP_API_KEY_ID and CDP_API_KEY_SECRET (Secret API Key from the
Coinbase Developer Platform portal). Without both, the integration reports
``not_configured`` and the web app keeps the paid flow disabled.
"""

from __future__ import annotations

import base64
import logging
import re
import secrets
import time
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any
from urllib.parse import urlparse

import httpx
import jwt
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from app.config import settings
from app.services.auth import api_error
from app.services.provenance import iso_utc

logger = logging.getLogger(__name__)

ADDRESS_RE = re.compile(r"^0x[a-fA-F0-9]{40}$")
ZERO_ADDRESS = "0x" + "0" * 40
_JWT_TTL_S = 120


@dataclass(frozen=True)
class OnrampAsset:
    symbol: str
    name: str


@dataclass(frozen=True)
class OnrampNetwork:
    id: str
    label: str
    chain_id: int
    assets: tuple[OnrampAsset, ...]
    receive_assets: tuple[str, ...]
    note: str


# Only pairs supported by Coinbase Onramp's L2 sends are declared. Per the
# provider's current layer-2 matrix, USDC is supported on Ethereum, Base,
# Optimism, Polygon and Solana, while Arbitrum is listed for ETH. Assets and
# availability can still vary by region and are finally confirmed by the
# hosted checkout page.
ETH = OnrampAsset("ETH", "Ether")
USDC = OnrampAsset("USDC", "USD Coin")

ONRAMP_NETWORKS: tuple[OnrampNetwork, ...] = (
    OnrampNetwork(
        id="base",
        label="Base",
        chain_id=8453,
        assets=(USDC, ETH),
        receive_assets=("ETH", "USDC"),
        note="Low-fee Ethereum L2. Common for USDC and widely supported by exchanges.",
    ),
    OnrampNetwork(
        id="ethereum",
        label="Ethereum",
        chain_id=1,
        assets=(ETH, USDC),
        receive_assets=("ETH", "USDC"),
        note="Ethereum mainnet. Transfers can cost more in gas than on L2 networks.",
    ),
    OnrampNetwork(
        id="optimism",
        label="Optimism",
        chain_id=10,
        assets=(ETH, USDC),
        receive_assets=("ETH", "USDC"),
        note="Ethereum L2. Make sure the sender supports Optimism withdrawals.",
    ),
    OnrampNetwork(
        id="polygon",
        label="Polygon",
        chain_id=137,
        assets=(ETH, USDC),
        receive_assets=("ETH", "USDC", "POL"),
        note="Polygon PoS network. POL is used for gas on this network.",
    ),
    OnrampNetwork(
        id="arbitrum",
        label="Arbitrum",
        chain_id=42161,
        assets=(ETH,),
        receive_assets=("ETH", "USDC"),
        note="Card/bank purchases here are limited to ETH; use an exchange or bridge for USDC on Arbitrum.",
    ),
)
_NETWORKS_BY_ID = {network.id: network for network in ONRAMP_NETWORKS}


def _status() -> tuple[str, list[str], str | None]:
    """Return (status, missing env names, configuration error)."""
    if not settings.onramp_enabled:
        return "disabled", [], None
    missing: list[str] = []
    if not (settings.cdp_api_key_id or "").strip():
        missing.append("CDP_API_KEY_ID")
    if not (settings.cdp_api_key_secret or "").strip():
        missing.append("CDP_API_KEY_SECRET")
    if missing:
        return "not_configured", missing, None
    try:
        _load_cdp_key(settings.cdp_api_key_secret or "")
    except ValueError:
        return (
            "misconfigured",
            [],
            "CDP_API_KEY_SECRET is not a valid CDP Ed25519 or EC private key.",
        )
    return "ready", [], None


def onramp_config() -> dict[str, Any]:
    status, missing, error = _status()
    return {
        "enabled": status == "ready",
        "status": status,
        "provider": {
            "id": "coinbase_onramp",
            "name": "Coinbase Onramp",
            "mode": "hosted_checkout",
            "host": "pay.coinbase.com",
        },
        "sign_in_required": True,
        "missing_configuration": missing,
        "configuration_error": error,
        "networks": [
            {
                "id": network.id,
                "label": network.label,
                "chain_id": network.chain_id,
                "assets": [{"symbol": asset.symbol, "name": asset.name} for asset in network.assets],
                "receive_assets": list(network.receive_assets),
                "note": network.note,
            }
            for network in ONRAMP_NETWORKS
        ],
        "note": (
            "Coinbase Onramp is a third-party hosted checkout. Klurien does not process "
            "payments, hold funds or receive wallet keys. Coinbase handles payment methods, "
            "identity checks, limits, fees and country availability, and delivers crypto "
            "on-chain to the wallet address you choose."
        ),
    }


def _load_cdp_key(secret: str) -> tuple[Any, str]:
    """Parse a CDP Secret API Key into a signing key and JWT algorithm."""
    raw = secret.strip()
    if raw.startswith("-----BEGIN"):
        pem = raw.replace("\\n", "\n")
        try:
            key = serialization.load_pem_private_key(pem.encode("utf-8"), password=None)
        except Exception as exc:  # cryptography raises several value/type errors
            raise ValueError("CDP private key PEM could not be parsed.") from exc
        if isinstance(key, Ed25519PrivateKey):
            return key, "EdDSA"
        if isinstance(key, ec.EllipticCurvePrivateKey):
            return key, "ES256"
        raise ValueError("Unsupported CDP private key type.")
    normalized = raw.replace("\\n", "").replace("\n", "").replace("\r", "")
    try:
        decoded = base64.b64decode(normalized, validate=True)
    except Exception as exc:
        raise ValueError("CDP Ed25519 key is not valid base64.") from exc
    if len(decoded) != 64:
        raise ValueError("CDP Ed25519 key must decode to 64 bytes.")
    # The CDP key file contains a 32-byte seed followed by the 32-byte public key.
    return Ed25519PrivateKey.from_private_bytes(decoded[:32]), "EdDSA"


def build_cdp_jwt(
    key_id: str,
    key_secret: str,
    method: str,
    host: str,
    path: str,
    *,
    now: int | None = None,
) -> str:
    """Create a short-lived CDP bearer JWT bound to one method/host/path."""
    key, algorithm = _load_cdp_key(key_secret)
    issued = int(time.time()) if now is None else now
    headers = {
        "kid": key_id,
        "nonce": secrets.token_hex(16),
        "typ": "JWT",
    }
    claims = {
        "sub": key_id,
        "iss": "cdp",
        "aud": ["cdp_service"],
        "nbf": issued,
        "exp": issued + _JWT_TTL_S,
        "uri": f"{method.upper()} {host}{path}",
    }
    return jwt.encode(claims, key, algorithm=algorithm, headers=headers)


def _resolve_pair(network_id: str, asset_symbol: str) -> tuple[OnrampNetwork, OnrampAsset]:
    network = _NETWORKS_BY_ID.get(network_id.strip().lower())
    if network is None:
        raise api_error(
            422,
            "unsupported_onramp_network",
            f"Coinbase Onramp network '{network_id}' is not supported in this integration.",
        )
    symbol = asset_symbol.strip().upper()
    for asset in network.assets:
        if asset.symbol == symbol:
            return network, asset
    supported = ", ".join(asset.symbol for asset in network.assets)
    raise api_error(
        422,
        "unsupported_onramp_asset",
        f"Coinbase Onramp supports {supported} on {network.label} in this integration.",
    )


def validate_onramp_address(address: str) -> str:
    candidate = address.strip()
    if not ADDRESS_RE.match(candidate):
        raise api_error(422, "invalid_address", "Enter a valid 0x… public wallet address.")
    if candidate.lower() == ZERO_ADDRESS:
        raise api_error(422, "invalid_address", "The zero address cannot receive a purchase.")
    return candidate


def _safe_provider_detail(response: httpx.Response) -> str | None:
    try:
        payload = response.json()
    except ValueError:
        return None
    if isinstance(payload, dict):
        error = payload.get("error")
        if isinstance(error, dict):
            message = error.get("message") or error.get("detail")
            if isinstance(message, str) and message.strip():
                return message.strip()[:300]
        if isinstance(error, str) and error.strip():
            return error.strip()[:300]
        message = payload.get("message") or payload.get("detail")
        if isinstance(message, str) and message.strip():
            return message.strip()[:300]
    return None


def _extract_onramp_url(payload: dict[str, Any]) -> str | None:
    candidates: list[Any] = [
        payload.get("onrampUrl"),
        (payload.get("session") or {}).get("onrampUrl") if isinstance(payload.get("session"), dict) else None,
        ((payload.get("data") or {}).get("session") or {}).get("onrampUrl")
        if isinstance(payload.get("data"), dict)
        and isinstance((payload.get("data") or {}).get("session"), dict)
        else None,
    ]
    for candidate in candidates:
        if isinstance(candidate, str) and candidate.strip():
            return candidate.strip()
    return None


def _validate_onramp_url(url: str) -> str:
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or not (host == "coinbase.com" or host.endswith(".coinbase.com")):
        raise api_error(
            502,
            "onramp_invalid_response",
            "Coinbase Onramp returned an unexpected checkout URL; no link was opened.",
        )
    return url


def request_coinbase_onramp_session(
    address: str,
    network_id: str,
    asset_symbol: str,
    *,
    key_id: str,
    key_secret: str,
    api_base: str = "https://api.cdp.coinbase.com/platform",
    redirect_url: str | None = None,
    timeout_s: float = 10.0,
    transport: httpx.BaseTransport | None = None,
    now: int | None = None,
) -> dict[str, Any]:
    """Call the Coinbase Onramp session API and return checkout metadata."""
    network, asset = _resolve_pair(network_id, asset_symbol)
    destination = validate_onramp_address(address)

    base = api_base.rstrip("/")
    url = f"{base}/v2/onramp/sessions"
    parsed = urlparse(url)
    token = build_cdp_jwt(
        key_id,
        key_secret,
        "POST",
        parsed.netloc,
        parsed.path,
        now=now,
    )
    body: dict[str, str] = {
        "destinationAddress": destination,
        "destinationNetwork": network.id,
        "purchaseCurrency": asset.symbol,
    }
    if redirect_url:
        body["redirectUrl"] = redirect_url

    try:
        with httpx.Client(timeout=timeout_s, transport=transport, follow_redirects=False) as client:
            response = client.post(
                url,
                json=body,
                headers={
                    "Authorization": f"Bearer {token}",
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                },
            )
    except httpx.TimeoutException as exc:
        logger.warning("Coinbase Onramp session request timed out")
        raise api_error(
            504,
            "onramp_timeout",
            "Coinbase Onramp did not respond in time. Try again in a moment.",
        ) from exc
    except httpx.HTTPError as exc:
        logger.warning("Coinbase Onramp session request failed: %s", type(exc).__name__)
        raise api_error(
            502,
            "onramp_unreachable",
            "Coinbase Onramp could not be reached. Try again in a moment.",
        ) from exc

    if response.status_code >= 400:
        detail = _safe_provider_detail(response)
        logger.warning(
            "Coinbase Onramp session rejected: status=%s detail=%s",
            response.status_code,
            detail,
        )
        suffix = f" ({detail})" if detail else ""
        raise api_error(
            502,
            "onramp_provider_error",
            f"Coinbase Onramp could not create a checkout link{suffix}.",
        )

    try:
        payload = response.json()
    except ValueError as exc:
        raise api_error(
            502,
            "onramp_invalid_response",
            "Coinbase Onramp returned an unreadable response; no link was opened.",
        ) from exc
    if not isinstance(payload, dict):
        raise api_error(
            502,
            "onramp_invalid_response",
            "Coinbase Onramp returned an unexpected response; no link was opened.",
        )
    checkout_url = _extract_onramp_url(payload)
    if not checkout_url:
        raise api_error(
            502,
            "onramp_invalid_response",
            "Coinbase Onramp did not return a checkout link; nothing was opened.",
        )
    return {
        "provider": "coinbase_onramp",
        "provider_name": "Coinbase Onramp",
        "onramp_url": _validate_onramp_url(checkout_url),
        "network": network.id,
        "network_label": network.label,
        "asset": asset.symbol,
        "address": destination,
        "single_use": True,
    }


def create_onramp_session(address: str, network_id: str, asset_symbol: str) -> dict[str, Any]:
    """Create a checkout session with the configured provider, or fail closed."""
    status, missing, error = _status()
    if status == "disabled":
        raise api_error(
            503,
            "onramp_disabled",
            "Card and bank purchases are disabled on this deployment.",
        )
    if status == "not_configured":
        raise api_error(
            503,
            "onramp_not_configured",
            "Card and bank purchases are not configured: missing " + ", ".join(missing) + ".",
        )
    if status == "misconfigured":
        raise api_error(
            503,
            "onramp_misconfigured",
            error or "Card and bank purchases are misconfigured.",
        )
    return request_coinbase_onramp_session(
        address,
        network_id,
        asset_symbol,
        key_id=settings.cdp_api_key_id or "",
        key_secret=settings.cdp_api_key_secret or "",
        api_base=settings.coinbase_onramp_api_base,
        redirect_url=settings.coinbase_onramp_redirect_url,
        timeout_s=settings.coinbase_onramp_timeout_s,
    )


def meta(**extra: object) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "served_at": iso_utc(datetime.now(UTC)),
        "custody": "non_custodial",
        "server_can_sign": False,
        "server_processes_payment": False,
    }
    payload.update(extra)
    return payload
