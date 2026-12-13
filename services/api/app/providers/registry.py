from __future__ import annotations

import logging
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta

from app.providers.base import MarketDataProvider, ProviderError, ProviderHealth, ProviderMeta
from app.providers.binance import BinanceProvider
from app.providers.cnbc import CnbcProvider
from app.providers.nasdaq import NasdaqProvider
from app.providers.sec import SecEdgarProvider
from app.providers.yahoo import YahooProvider

logger = logging.getLogger(__name__)


class ProviderRegistry:
    def __init__(self) -> None:
        self._providers: dict[str, MarketDataProvider] = {
            "cnbc": CnbcProvider(),
            "nasdaq": NasdaqProvider(),
            "binance": BinanceProvider(),
            "yahoo": YahooProvider(),
            "sec_edgar": SecEdgarProvider(),
        }
        self._health_cache: tuple[datetime, list[dict[str, object]]] | None = None

    def get(self, name: str) -> MarketDataProvider:
        provider = self._providers.get(name)
        if provider is None:
            raise ProviderError(
                "unknown_provider",
                f"Provider '{name}' is not registered.",
                provider=name,
                status_code=400,
                detail=f"Registered: {sorted(self._providers)}",
            )
        return provider

    def names(self) -> list[str]:
        return sorted(self._providers)

    def metas(self) -> list[ProviderMeta]:
        return [provider.meta for provider in self._providers.values()]

    def health(self, force: bool = False) -> list[dict[str, object]]:
        now = datetime.now(UTC)
        if not force and self._health_cache and now - self._health_cache[0] < timedelta(seconds=300):
            return self._health_cache[1]

        def check(provider: MarketDataProvider) -> dict[str, object]:
            health: ProviderHealth = provider.health()
            return {
                "provider": health.provider,
                "status": health.status,
                "latency_ms": health.latency_ms,
                "detail": health.detail,
                "checked_at": (health.checked_at or now).isoformat(),
            }

        with ThreadPoolExecutor(max_workers=len(self._providers)) as pool:
            results = list(pool.map(check, self._providers.values()))

        self._health_cache = (now, results)
        return results

    def close_all(self) -> None:
        for provider in self._providers.values():
            try:
                provider.close()
            except Exception:  # noqa: BLE001
                logger.exception("Failed to close provider %s", provider.meta.id)


registry = ProviderRegistry()
