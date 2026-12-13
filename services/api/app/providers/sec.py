"""SEC EDGAR provider: official filings and XBRL company facts.

Fair-access policy: a descriptive User-Agent (configured) and at most ~7
requests/second, enforced with a process-local minimum interval. Responses are
returned exactly as published; normalisation happens in the company service.
"""

from __future__ import annotations

import threading
import time
from datetime import UTC, datetime
from typing import Any

import httpx

from app.config import settings
from app.providers.base import (
    LicenseInfo,
    MarketDataProvider,
    OHLCVResult,
    ProviderCapabilities,
    ProviderError,
    ProviderHealth,
    ProviderMeta,
    Quote,
)

TICKERS_URL = "https://www.sec.gov/files/company_tickers.json"
SUBMISSIONS_URL = "https://data.sec.gov/submissions/CIK{cik}.json"
FACTS_URL = "https://data.sec.gov/api/xbrl/companyfacts/CIK{cik}.json"
ARCHIVE_URL = "https://www.sec.gov/Archives/edgar/data/{cik_int}/{accession_nodash}/{document}"
MIN_INTERVAL_S = 0.15
TICKERS_TTL_S = 3600


class SecEdgarProvider(MarketDataProvider):
    meta = ProviderMeta(
        id="sec_edgar",
        name="SEC EDGAR (official filings and XBRL facts)",
        datasets=("company.profile", "company.filings", "company.statements"),
        license=LicenseInfo(
            name="U.S. SEC public filings and XBRL data",
            redistribution="public_record",
            terms_url="https://www.sec.gov/about/privacy-information",
            attribution="Data via SEC EDGAR",
            note=(
                "Public company filings. Respect SEC fair-access limits: descriptive "
                "User-Agent and no more than 10 requests per second."
            ),
        ),
        homepage="https://www.sec.gov/edgar",
        delay_policy="none",
        capabilities=ProviderCapabilities(
            asset_classes=("equity",),
            intervals=("annual", "quarterly"),
            realtime="none",
            authentication="none",
            redistribution="public_record",
            historical_depth="All EDGAR filings and XBRL facts published for a filer.",
            notes=(
                "Requires a descriptive User-Agent with contact information.",
                "Statements are as-reported XBRL facts, not analyst estimates.",
            ),
        ),
    )

    def __init__(self) -> None:
        self._client = httpx.Client(
            timeout=settings.http_timeout_s,
            headers={
                "User-Agent": settings.sec_user_agent,
                "Accept": "application/json",
                "Accept-Encoding": "gzip, deflate",
            },
            follow_redirects=True,
        )
        self._lock = threading.Lock()
        self._last_request = 0.0
        self._tickers: dict[str, str] | None = None
        self._tickers_at: float = 0.0

    def close(self) -> None:
        self._client.close()

    def _throttle(self) -> None:
        with self._lock:
            wait = MIN_INTERVAL_S - (time.monotonic() - self._last_request)
            if wait > 0:
                time.sleep(wait)
            self._last_request = time.monotonic()

    def _get(self, url: str) -> Any:
        self._throttle()
        try:
            response = self._client.get(url)
        except httpx.TimeoutException as exc:
            raise ProviderError(
                "upstream_timeout",
                "SEC EDGAR did not respond in time.",
                provider=self.meta.id,
                status_code=504,
                detail=str(exc),
            ) from exc
        except httpx.HTTPError as exc:
            raise ProviderError(
                "upstream_unreachable",
                "SEC EDGAR could not be reached.",
                provider=self.meta.id,
                status_code=502,
                detail=str(exc),
            ) from exc

        if response.status_code == 404:
            raise ProviderError(
                "symbol_not_found",
                "SEC EDGAR has no record for this filer.",
                provider=self.meta.id,
                status_code=404,
            )
        if response.status_code in {403, 429}:
            raise ProviderError(
                "rate_limited",
                "SEC EDGAR rejected the request (fair-access limit or User-Agent).",
                provider=self.meta.id,
                status_code=429,
                detail=f"HTTP {response.status_code}",
            )
        if response.status_code >= 400:
            raise ProviderError(
                "upstream_error",
                f"SEC EDGAR returned HTTP {response.status_code}.",
                provider=self.meta.id,
                status_code=502,
            )
        try:
            return response.json()
        except ValueError as exc:
            raise ProviderError(
                "invalid_upstream_payload",
                "SEC EDGAR returned a non-JSON response.",
                provider=self.meta.id,
                status_code=502,
                detail=str(exc),
            ) from exc

    def tickers(self) -> dict[str, str]:
        now = time.monotonic()
        if self._tickers is not None and now - self._tickers_at < TICKERS_TTL_S:
            return self._tickers
        payload = self._get(TICKERS_URL)
        mapping: dict[str, str] = {}
        if isinstance(payload, dict):
            for item in payload.values():
                try:
                    mapping[str(item["ticker"]).upper()] = f"{int(item['cik_str']):010d}"
                except (KeyError, TypeError, ValueError):
                    continue
        if not mapping:
            raise ProviderError(
                "invalid_upstream_payload",
                "SEC ticker directory was empty or malformed.",
                provider=self.meta.id,
            )
        self._tickers = mapping
        self._tickers_at = now
        return mapping

    def cik_for(self, symbol: str) -> str | None:
        return self.tickers().get(symbol.strip().upper())

    def submissions(self, cik: str) -> dict[str, Any]:
        return self._get(SUBMISSIONS_URL.format(cik=cik))

    def company_facts(self, cik: str) -> dict[str, Any]:
        return self._get(FACTS_URL.format(cik=cik))

    @staticmethod
    def filing_url(cik: str, accession: str, document: str | None) -> str:
        return ARCHIVE_URL.format(
            cik_int=int(cik),
            accession_nodash=accession.replace("-", ""),
            document=document or "",
        )

    def ohlcv(self, symbol: str, interval: str, range_: str) -> OHLCVResult:
        raise ProviderError(
            "unsupported_dataset",
            "SEC EDGAR does not provide market prices.",
            provider=self.meta.id,
            status_code=422,
        )

    def quote(self, symbol: str) -> Quote:
        raise ProviderError(
            "unsupported_dataset",
            "SEC EDGAR does not provide quotes.",
            provider=self.meta.id,
            status_code=422,
        )

    def health(self) -> ProviderHealth:
        started = time.perf_counter()
        try:
            self.submissions("0000320193")
            latency = round((time.perf_counter() - started) * 1000, 1)
            return ProviderHealth(
                provider=self.meta.id,
                status="ok",
                latency_ms=latency,
                detail="Submissions API reachable",
                checked_at=datetime.now(UTC),
            )
        except ProviderError as exc:
            return ProviderHealth(
                provider=self.meta.id,
                status="degraded" if exc.code == "rate_limited" else "error",
                latency_ms=round((time.perf_counter() - started) * 1000, 1),
                detail=exc.message,
                checked_at=datetime.now(UTC),
            )
        except Exception as exc:  # noqa: BLE001
            return ProviderHealth(
                provider=self.meta.id,
                status="error",
                latency_ms=round((time.perf_counter() - started) * 1000, 1),
                detail=f"{type(exc).__name__}: {exc}",
                checked_at=datetime.now(UTC),
            )
