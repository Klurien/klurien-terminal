"""Company intelligence from SEC EDGAR.

Filings and XBRL facts are public records. This service stores reference data
and immutable fact snapshots, then normalises statements on read. It never
fills a missing fact, never mixes estimates with reported values, and keeps the
SEC concept name and accession metadata on every number.
"""

from __future__ import annotations

import hashlib
import json
import logging
import time
from dataclasses import asdict
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from app.db import SessionLocal
from app.models import CompanyFactSnapshot, CompanyFiling, CompanyProfile, ProviderFetch
from app.providers.base import ProviderError
from app.providers.registry import registry
from app.providers.sec import FACTS_URL, SUBMISSIONS_URL, SecEdgarProvider
from app.services.provenance import iso_utc

logger = logging.getLogger(__name__)

sec: SecEdgarProvider = registry.get("sec_edgar")  # type: ignore[assignment]

PROFILE_TTL = timedelta(hours=24)
FACTS_TTL = timedelta(hours=24)
MAX_FILINGS = 400
MAX_COMPARE = 5

# Preferred XBRL concepts per metric, in order. The first concept with data
# wins; the chosen concept is always reported.
METRICS: dict[str, tuple[tuple[str, ...], str]] = {
    "revenue": (
        (
            "RevenueFromContractWithCustomerExcludingAssessedTax",
            "Revenues",
            "SalesRevenueNet",
        ),
        "USD",
    ),
    "gross_profit": (("GrossProfit",), "USD"),
    "operating_income": (("OperatingIncomeLoss",), "USD"),
    "net_income": (("NetIncomeLoss",), "USD"),
    "eps_diluted": (("EarningsPerShareDiluted",), "USD/shares"),
    "assets": (("Assets",), "USD"),
    "liabilities": (("Liabilities",), "USD"),
    "equity": (("StockholdersEquity",), "USD"),
    "operating_cash_flow": (("NetCashProvidedByUsedInOperatingActivities",), "USD"),
    "capex": (("PaymentsToAcquirePropertyPlantAndEquipment",), "USD"),
    "current_assets": (("AssetsCurrent",), "USD"),
    "current_liabilities": (("LiabilitiesCurrent",), "USD"),
    "inventory": (("InventoryNet",), "USD"),
    "cash_and_equivalents": (("CashAndCashEquivalentsAtCarryingValue",), "USD"),
    "dividends_paid": (
        ("PaymentsOfDividendsCommonStock", "PaymentsOfDividends"),
        "USD",
    ),
}

PERIOD_FORMS = {"annual": {"10-K"}, "quarterly": {"10-Q"}}

# ISO currency codes that can appear as XBRL unit keys. Klurien only reads
# monetary facts in USD; any other reported currency is surfaced rather than
# converted, because converting would invent a value the filer never reported.
CURRENCY_UNITS = {
    "USD",
    "EUR",
    "GBP",
    "JPY",
    "CNY",
    "CAD",
    "AUD",
    "CHF",
    "INR",
    "BRL",
    "ZAR",
    "NGN",
    "KES",
    "MXN",
    "SGD",
    "HKD",
    "KRW",
    "SEK",
    "NOK",
    "DKK",
}


# Balance-sheet facts are instant values at period_end and have no start date.
# Every other metric is a duration fact and must match the requested horizon:
# annual 10-K values cover ~12 months; quarterly values cover ~3 months. A 10-K
# can also contain Q4 durations ending on the fiscal year end, and a 10-Q can
# contain year-to-date cash-flow durations. Filtering on duration prevents
# those values from being mislabelled as annual or quarterly.
INSTANT_METRICS = {
    "assets",
    "liabilities",
    "equity",
    "current_assets",
    "current_liabilities",
    "inventory",
    "cash_and_equivalents",
}

# Ratio engine 1.0.0 is deliberately small, explicit and auditable. Every
# result carries its formula and the as-reported facts used to calculate it.
# A ratio is only calculated when every input exists for the same period.
RATIO_ENGINE_VERSION = "1.0.0"

RATIO_DEFINITIONS: list[dict[str, Any]] = [
    {
        "id": "gross_margin",
        "label": "Gross margin",
        "formula": "gross_profit / revenue",
        "unit": "ratio",
        "requires": ["gross_profit", "revenue"],
    },
    {
        "id": "operating_margin",
        "label": "Operating margin",
        "formula": "operating_income / revenue",
        "unit": "ratio",
        "requires": ["operating_income", "revenue"],
    },
    {
        "id": "net_margin",
        "label": "Net margin",
        "formula": "net_income / revenue",
        "unit": "ratio",
        "requires": ["net_income", "revenue"],
    },
    {
        "id": "operating_cash_flow_margin",
        "label": "Operating cash flow margin",
        "formula": "operating_cash_flow / revenue",
        "unit": "ratio",
        "requires": ["operating_cash_flow", "revenue"],
    },
    {
        "id": "free_cash_flow_margin",
        "label": "Free cash flow margin",
        "formula": "(operating_cash_flow - capex) / revenue",
        "unit": "ratio",
        "requires": ["operating_cash_flow", "capex", "revenue"],
    },
    {
        "id": "return_on_assets",
        "label": "Return on assets",
        "formula": "net_income / assets (ending)",
        "unit": "ratio",
        "requires": ["net_income", "assets"],
    },
    {
        "id": "return_on_equity",
        "label": "Return on equity",
        "formula": "net_income / equity (ending)",
        "unit": "ratio",
        "requires": ["net_income", "equity"],
    },
    {
        "id": "liabilities_to_equity",
        "label": "Liabilities / equity",
        "formula": "liabilities / equity (ending)",
        "unit": "multiple",
        "requires": ["liabilities", "equity"],
    },
    {
        "id": "current_ratio",
        "label": "Current ratio",
        "formula": "current_assets / current_liabilities",
        "unit": "multiple",
        "requires": ["current_assets", "current_liabilities"],
    },
    {
        "id": "quick_ratio",
        "label": "Quick ratio",
        "formula": "(current_assets - inventory) / current_liabilities",
        "unit": "multiple",
        "requires": ["current_assets", "inventory", "current_liabilities"],
    },
    {
        "id": "asset_turnover",
        "label": "Asset turnover",
        "formula": "revenue / assets (ending)",
        "unit": "multiple",
        "requires": ["revenue", "assets"],
    },
    {
        "id": "capex_intensity",
        "label": "Capex intensity",
        "formula": "capex / revenue",
        "unit": "ratio",
        "requires": ["capex", "revenue"],
    },
    {
        "id": "dividend_payout",
        "label": "Dividend payout",
        "formula": "dividends_paid / net_income",
        "unit": "ratio",
        "requires": ["dividends_paid", "net_income"],
    },
    {
        "id": "revenue_growth",
        "label": "Revenue growth",
        "formula": "(revenue - prior revenue) / prior revenue",
        "unit": "ratio",
        "requires": ["revenue"],
        "requires_prior": True,
    },
    {
        "id": "net_income_growth",
        "label": "Net income growth",
        "formula": "(net_income - prior net_income) / prior net_income",
        "unit": "ratio",
        "requires": ["net_income"],
        "requires_prior": True,
    },
    {
        "id": "eps_growth",
        "label": "Diluted EPS growth",
        "formula": "(eps_diluted - prior eps_diluted) / prior eps_diluted",
        "unit": "ratio",
        "requires": ["eps_diluted"],
        "requires_prior": True,
    },
]


def _license() -> dict[str, Any]:
    return asdict(sec.meta.license)


def _instrument(profile: CompanyProfile, units: str = "USD") -> dict[str, Any]:
    return {
        "symbol": profile.symbol,
        "name": profile.name,
        "asset_class": "equity",
        "exchange": (profile.exchanges or [None])[0],
        "currency": "USD",
        "units": units,
        "in_catalog": True,
    }


def company_meta(
    *,
    dataset: str,
    profile: CompanyProfile,
    source_url: str,
    retrieved_at: datetime,
    cache: str,
    frequency: str,
    units: str = "USD",
    observation_end: str | None = None,
    content_hash: str | None = None,
    warnings: list[str] | None = None,
    quality: dict[str, Any] | None = None,
) -> dict[str, Any]:
    now = datetime.now(UTC)
    meta: dict[str, Any] = {
        "provider": sec.meta.id,
        "provider_name": sec.meta.name,
        "dataset": dataset,
        "instrument": _instrument(profile, units),
        "retrieved_at": iso_utc(retrieved_at),
        "served_at": iso_utc(now),
        "observation_start": None,
        "observation_end": observation_end,
        "currency": "USD",
        "units": units,
        "frequency": frequency,
        "update_frequency": "when filed with the SEC",
        "delay": "public_record",
        "is_live": False,
        "cache": cache,
        "quality": quality or {"status": "ok", "checks": ["official_sec_source"]},
        "warnings": warnings or [],
        "license": _license(),
        "provider_homepage": sec.meta.homepage,
        "source_url": source_url,
        "cik": profile.cik,
    }
    if content_hash:
        meta["content_hash"] = content_hash
    return meta


class CompanyService:
    def __init__(self, db: Session) -> None:
        self.db = db

    def _record_sec(
        self,
        dataset: str,
        symbol: str,
        status: str,
        started: float,
        error_code: str | None = None,
        detail: str | None = None,
    ) -> None:
        """Log SEC calls so the Data Center freshness panel reflects company data."""
        try:
            # A separate short session keeps the request transaction untouched.
            with SessionLocal() as log_db:
                log_db.add(
                    ProviderFetch(
                        provider=sec.meta.id,
                        dataset=dataset,
                        symbol=symbol,
                        status=status,
                        latency_ms=int((time.perf_counter() - started) * 1000),
                        error_code=error_code,
                        error_detail=(detail or "")[:2000] or None,
                        requested_at=datetime.now(UTC),
                    )
                )
                log_db.commit()
        except Exception:  # noqa: BLE001 - observability must not mask the result
            logger.exception("Could not record SEC provider fetch")

    # ---------------------------------------------------------------- profile
    def _profile(self, symbol: str, force: bool = False) -> tuple[CompanyProfile, str]:
        symbol = symbol.strip().upper()
        existing = self.db.get(CompanyProfile, symbol)
        now = datetime.now(UTC)
        if existing and not force and now - existing.retrieved_at < PROFILE_TTL:
            return existing, "db_hit"

        cik = sec.cik_for(symbol)
        if cik is None:
            raise ProviderError(
                "company_not_found",
                f"'{symbol}' is not a company with an SEC filing record.",
                provider=sec.meta.id,
                status_code=404,
                detail="The SEC ticker directory has no CIK for this symbol.",
            )
        started = time.perf_counter()
        try:
            submissions = sec.submissions(cik)
        except ProviderError as exc:
            self._record_sec("company.profile", symbol, "error", started, exc.code, exc.detail or exc.message)
            raise
        source_url = SUBMISSIONS_URL.format(cik=cik)

        profile = existing or CompanyProfile(symbol=symbol, cik=cik, name=symbol)
        profile.cik = cik
        profile.name = str(submissions.get("name") or symbol)
        profile.tickers = [str(item) for item in submissions.get("tickers") or []]
        profile.exchanges = [str(item) for item in submissions.get("exchanges") or []]
        profile.sic = str(submissions.get("sic")) if submissions.get("sic") is not None else None
        profile.sic_description = submissions.get("sicDescription")
        profile.state_of_incorporation = submissions.get("stateOfIncorporation")
        profile.fiscal_year_end = submissions.get("fiscalYearEnd")
        profile.category = submissions.get("category")
        profile.entity_type = submissions.get("entityType")
        profile.website = submissions.get("website")
        profile.source_url = source_url
        profile.retrieved_at = now
        profile.updated_at = now
        profile = self.db.merge(profile)
        self._store_filings(symbol, cik, submissions, now)
        self.db.commit()
        self.db.refresh(profile)
        self._record_sec("company.profile", symbol, "ok", started)
        return profile, "miss"

    def _store_filings(self, symbol: str, cik: str, submissions: dict[str, Any], now: datetime) -> None:
        recent = (submissions.get("filings") or {}).get("recent") or {}
        accessions = recent.get("accessionNumber") or []
        rows: list[dict[str, Any]] = []
        for index, accession in enumerate(accessions[:MAX_FILINGS]):
            try:
                filed_date = datetime.strptime(str(recent["filingDate"][index]), "%Y-%m-%d").date()
            except (KeyError, IndexError, TypeError, ValueError):
                continue
            report_raw = (recent.get("reportDate") or [None] * len(accessions))[index]
            try:
                report_date = datetime.strptime(str(report_raw), "%Y-%m-%d").date() if report_raw else None
            except ValueError:
                report_date = None
            document = (recent.get("primaryDocument") or [None] * len(accessions))[index]
            rows.append(
                {
                    "accession_number": str(accession),
                    "cik": cik,
                    "symbol": symbol,
                    "form": str((recent.get("form") or ["?"] * len(accessions))[index]),
                    "filed_date": filed_date,
                    "report_date": report_date,
                    "primary_document": document,
                    "description": (recent.get("primaryDocDescription") or [None] * len(accessions))[index],
                    "source_url": SecEdgarProvider.filing_url(cik, str(accession), document),
                    "retrieved_at": now,
                }
            )
        if not rows:
            return
        statement = insert(CompanyFiling).values(rows)
        statement = statement.on_conflict_do_update(
            index_elements=[CompanyFiling.accession_number],
            set_={
                "form": statement.excluded.form,
                "filed_date": statement.excluded.filed_date,
                "report_date": statement.excluded.report_date,
                "primary_document": statement.excluded.primary_document,
                "description": statement.excluded.description,
                "source_url": statement.excluded.source_url,
                "retrieved_at": statement.excluded.retrieved_at,
            },
        )
        self.db.execute(statement)

    def profile(self, symbol: str, force: bool = False) -> dict[str, Any]:
        profile, cache = self._profile(symbol, force)
        latest_filing = self.db.execute(
            select(CompanyFiling)
            .where(CompanyFiling.symbol == profile.symbol)
            .order_by(CompanyFiling.filed_date.desc())
            .limit(1)
        ).scalar_one_or_none()
        return {
            "data": {
                "profile": {
                    "symbol": profile.symbol,
                    "cik": profile.cik,
                    "name": profile.name,
                    "tickers": profile.tickers,
                    "exchanges": profile.exchanges,
                    "sic": profile.sic,
                    "sic_description": profile.sic_description,
                    "state_of_incorporation": profile.state_of_incorporation,
                    "fiscal_year_end": profile.fiscal_year_end,
                    "category": profile.category,
                    "entity_type": profile.entity_type,
                    "website": profile.website,
                    "latest_filing": (
                        {
                            "form": latest_filing.form,
                            "filed_date": latest_filing.filed_date.isoformat(),
                            "description": latest_filing.description,
                        }
                        if latest_filing
                        else None
                    ),
                }
            },
            "meta": company_meta(
                dataset="company.profile",
                profile=profile,
                source_url=profile.source_url,
                retrieved_at=profile.retrieved_at,
                cache=cache,
                frequency="as filed",
                units="entity",
            ),
        }

    # ---------------------------------------------------------------- filings
    def filings(self, symbol: str, limit: int = 20, form: str | None = None) -> dict[str, Any]:
        profile, cache = self._profile(symbol)
        statement = (
            select(CompanyFiling)
            .where(CompanyFiling.symbol == profile.symbol)
            .order_by(CompanyFiling.filed_date.desc())
            .limit(limit)
        )
        if form:
            statement = statement.where(CompanyFiling.form == form.upper())
        rows = self.db.execute(statement).scalars().all()
        return {
            "data": {
                "cik": profile.cik,
                "filings": [
                    {
                        "accession_number": row.accession_number,
                        "form": row.form,
                        "filed_date": row.filed_date.isoformat(),
                        "report_date": row.report_date.isoformat() if row.report_date else None,
                        "description": row.description,
                        "primary_document": row.primary_document,
                        "url": row.source_url,
                    }
                    for row in rows
                ],
            },
            "meta": company_meta(
                dataset="company.filings",
                profile=profile,
                source_url=profile.source_url,
                retrieved_at=profile.retrieved_at,
                cache=cache,
                frequency="filing",
                units="filing",
                observation_end=rows[0].filed_date.isoformat() if rows else None,
            ),
        }

    # ------------------------------------------------------------- statements
    def _snapshot(self, profile: CompanyProfile, force: bool = False) -> tuple[CompanyFactSnapshot, str]:
        now = datetime.now(UTC)
        latest = self.db.execute(
            select(CompanyFactSnapshot)
            .where(CompanyFactSnapshot.cik == profile.cik)
            .order_by(CompanyFactSnapshot.retrieved_at.desc())
            .limit(1)
        ).scalar_one_or_none()
        if latest and not force and now - latest.retrieved_at < FACTS_TTL:
            return latest, "db_hit"

        started = time.perf_counter()
        try:
            payload = sec.company_facts(profile.cik)
        except ProviderError as exc:
            self._record_sec(
                "company.statements",
                profile.symbol,
                "error",
                started,
                exc.code,
                exc.detail or exc.message,
            )
            raise
        canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"))
        digest = f"sha256:{hashlib.sha256(canonical.encode('utf-8')).hexdigest()}"
        if latest and latest.content_hash == digest:
            # Content is unchanged: keep the immutable snapshot rather than
            # duplicating hundreds of kilobytes, and say so in the metadata.
            return latest, "db_hit"

        snapshot = CompanyFactSnapshot(
            cik=profile.cik,
            symbol=profile.symbol,
            retrieved_at=now,
            content_hash=digest,
            source_url=FACTS_URL.format(cik=profile.cik),
            payload=payload,
        )
        self.db.add(snapshot)
        self.db.commit()
        self.db.refresh(snapshot)
        self._record_sec("company.statements", profile.symbol, "ok", started)
        return snapshot, "miss"

    def statements(
        self, symbol: str, period: str = "annual", limit: int = 6, force: bool = False
    ) -> dict[str, Any]:
        if period not in PERIOD_FORMS:
            raise ProviderError(
                "invalid_period",
                "period must be 'annual' or 'quarterly'.",
                provider=sec.meta.id,
                status_code=422,
            )
        profile, _ = self._profile(symbol)
        snapshot, cache = self._snapshot(profile, force)
        normalized = normalize_statements(snapshot.payload, period=period, limit=limit)
        warnings = list(normalized["notes"])
        if datetime.now(UTC) - snapshot.retrieved_at >= FACTS_TTL:
            warnings.append(
                "SEC content was unchanged since the stored snapshot; the snapshot was reused "
                f"(retrieved {iso_utc(snapshot.retrieved_at)})."
            )
        if not normalized["table"]:
            warnings.append("No as-reported XBRL facts matched the tracked metrics.")
        ratios = normalize_ratios(normalized)
        if ratios["coverage"]["available"] == 0:
            warnings.append("No financial ratio could be calculated from the reported facts.")
        return {
            "data": {
                "cik": profile.cik,
                "company": profile.name,
                "fiscal_year_end": profile.fiscal_year_end,
                **normalized,
                "ratio_engine": ratios,
            },
            "meta": company_meta(
                dataset="company.statements",
                profile=profile,
                source_url=snapshot.source_url,
                retrieved_at=snapshot.retrieved_at,
                cache=cache,
                frequency=period,
                observation_end=(normalized["periods"][0] if normalized["periods"] else None),
                content_hash=snapshot.content_hash,
                warnings=warnings,
                quality={
                    "status": "ok" if normalized["table"] else "degraded",
                    "checks": [
                        "official_sec_xbrl",
                        "as_reported_us_gaap",
                        "no_estimates",
                        "missing_values_not_filled",
                        "derived_ratios_same_period",
                        "ratio_inputs_preserved",
                    ],
                },
            ),
        }

    def compare(
        self,
        raw_symbols: list[str],
        period: str = "annual",
        limit: int = 4,
    ) -> dict[str, Any]:
        if period not in PERIOD_FORMS:
            raise ProviderError(
                "invalid_period",
                "period must be 'annual' or 'quarterly'.",
                provider=sec.meta.id,
                status_code=422,
            )
        symbols: list[str] = []
        for raw in raw_symbols:
            symbol = (raw or "").strip().upper()
            if symbol and symbol not in symbols:
                symbols.append(symbol)
        if not 2 <= len(symbols) <= MAX_COMPARE:
            raise ProviderError(
                "invalid_comparison",
                f"Compare between 2 and {MAX_COMPARE} symbols.",
                provider=sec.meta.id,
                status_code=422,
                detail=f"Received {len(symbols)} unique symbol(s).",
            )

        companies: list[dict[str, Any]] = []
        errors: list[dict[str, str]] = []
        retrieved: list[datetime] = []
        warnings: list[str] = []
        for symbol in symbols:
            try:
                response = self.statements(symbol, period=period, limit=limit)
            except ProviderError as exc:
                errors.append({"symbol": symbol, "code": exc.code, "message": exc.message})
                continue
            data = response["data"]
            meta = response["meta"]
            if meta.get("retrieved_at"):
                try:
                    retrieved.append(datetime.fromisoformat(str(meta["retrieved_at"]).replace("Z", "+00:00")))
                except ValueError:
                    pass
            table = data.get("table") or []
            latest = table[0] if table else {}
            ratio_period = (data.get("ratio_engine") or {}).get("periods") or []
            ratios = ratio_period[0]["ratios"] if ratio_period else {}
            companies.append(
                {
                    "symbol": symbol,
                    "name": data.get("company"),
                    "cik": data.get("cik"),
                    "fiscal_year_end": data.get("fiscal_year_end"),
                    "latest_period": latest.get("period_end"),
                    "latest_period_start": latest.get("period_start"),
                    "latest_period_days": latest.get("period_days"),
                    "periods": [row.get("period_end") for row in table],
                    "metrics": {name: latest.get(name) for name in METRICS}
                    if latest
                    else {name: None for name in METRICS},
                    "table": table,
                    "metric_series": data.get("metrics") or {},
                    "reporting_units": data.get("reporting_units") or ["USD"],
                    "ratios": ratios,
                    "ratio_periods": ratio_period,
                    "source": {
                        "provider": meta.get("provider"),
                        "provider_name": meta.get("provider_name"),
                        "content_hash": meta.get("content_hash"),
                        "retrieved_at": meta.get("retrieved_at"),
                        "source_url": meta.get("source_url"),
                        "quality": meta.get("quality"),
                        "license": meta.get("license"),
                    },
                }
            )

        if not companies:
            first = errors[0] if errors else None
            raise ProviderError(
                (first or {}).get("code", "comparison_unavailable"),
                (first or {}).get("message", "No company data could be loaded."),
                provider=sec.meta.id,
                status_code=404 if first and first.get("code") == "company_not_found" else 502,
                detail="; ".join(f"{item['symbol']}: {item['message']}" for item in errors),
            )
        if errors:
            warnings.append(
                "Some symbols failed and are listed in errors; the comparison contains only loaded companies."
            )
        if len(companies) < 2:
            warnings.append("Only one company loaded. This is not a valid multi-company comparison.")
        comparability = comparability_report(companies, period)
        for warning in comparability["warnings"]:
            if warning not in warnings:
                warnings.append(str(warning))
        warnings.append(
            "Coverage: only symbols with an SEC filer record and reported XBRL facts are included."
        )

        now = datetime.now(UTC)
        return {
            "data": {
                "period": period,
                "limit": limit,
                "requested": symbols,
                "companies": companies,
                "errors": errors,
                "comparability": comparability,
                "ratio_engine": {
                    "version": RATIO_ENGINE_VERSION,
                    "definitions": RATIO_DEFINITIONS,
                },
            },
            "meta": {
                "provider": sec.meta.id,
                "provider_name": sec.meta.name,
                "dataset": "company.comparison",
                "instrument": None,
                "retrieved_at": iso_utc(max(retrieved) if retrieved else now),
                "served_at": iso_utc(now),
                "observation_start": None,
                "observation_end": comparability.get("latest_period"),
                "currency": "USD",
                "units": "mixed",
                "frequency": period,
                "update_frequency": "when filed with the SEC",
                "delay": "public_record",
                "is_live": False,
                "cache": "mixed",
                "quality": {
                    "status": "ok" if not errors and len(companies) >= 2 else "partial",
                    "checks": [
                        "official_sec_xbrl",
                        "as_reported_us_gaap",
                        "no_estimates",
                        "missing_values_not_filled",
                        "periods_reported_per_company",
                    ],
                },
                "warnings": warnings,
                "license": _license(),
                "provider_homepage": sec.meta.homepage,
            },
        }

    def screener(
        self,
        *,
        min_revenue: float | None = None,
        min_net_margin: float | None = None,
        max_liabilities_to_equity: float | None = None,
        min_current_ratio: float | None = None,
        min_revenue_growth: float | None = None,
        sort: str = "revenue",
        order: str = "desc",
        limit: int = 25,
    ) -> dict[str, Any]:
        """Screen the companies whose SEC facts are already stored.

        This is deliberately not an SEC-wide screener. The universe is the set
        of companies with a stored XBRL fact snapshot in this database, and
        the response says so.
        """
        sort_fields = {
            "revenue",
            "net_margin",
            "liabilities_to_equity",
            "current_ratio",
            "revenue_growth",
        }
        if sort not in sort_fields:
            raise ProviderError(
                "invalid_sort",
                f"sort must be one of {sorted(sort_fields)}.",
                provider=sec.meta.id,
                status_code=422,
            )
        if order not in {"asc", "desc"}:
            raise ProviderError(
                "invalid_order",
                "order must be 'asc' or 'desc'.",
                provider=sec.meta.id,
                status_code=422,
            )

        latest_ids = select(func.max(CompanyFactSnapshot.id)).group_by(CompanyFactSnapshot.cik)
        snapshots = list(
            self.db.execute(
                select(CompanyFactSnapshot)
                .where(CompanyFactSnapshot.id.in_(latest_ids))
                .order_by(CompanyFactSnapshot.retrieved_at.desc())
                .limit(200)
            ).scalars()
        )
        rows: list[dict[str, Any]] = []
        errors: list[dict[str, str]] = []
        excluded = {"no_statements": 0, "missing_inputs": 0, "outside_filters": 0}
        for snapshot in snapshots:
            try:
                normalized = normalize_statements(snapshot.payload, period="annual", limit=2)
            except Exception as exc:  # noqa: BLE001 - one company must not break the screen
                errors.append({"symbol": snapshot.symbol, "code": "normalize_failed", "message": str(exc)})
                continue
            table = normalized["table"]
            if not table:
                excluded["no_statements"] += 1
                continue
            latest = table[0]
            ratios = normalize_ratios(normalized)
            ratio_periods = ratios["periods"]
            cells = ratio_periods[0]["ratios"] if ratio_periods else {}

            checks = [
                ("revenue", latest.get("revenue"), min_revenue, "min"),
                ("net_margin", _ok_ratio(cells, "net_margin"), min_net_margin, "min"),
                (
                    "liabilities_to_equity",
                    _ok_ratio(cells, "liabilities_to_equity"),
                    max_liabilities_to_equity,
                    "max",
                ),
                ("current_ratio", _ok_ratio(cells, "current_ratio"), min_current_ratio, "min"),
                ("revenue_growth", _ok_ratio(cells, "revenue_growth"), min_revenue_growth, "min"),
            ]
            missing = [
                name for name, value, threshold, _ in checks if threshold is not None and value is None
            ]
            if missing:
                excluded["missing_inputs"] += 1
                continue
            failed = [
                name
                for name, value, threshold, direction in checks
                if threshold is not None
                and value is not None
                and ((direction == "min" and value < threshold) or (direction == "max" and value > threshold))
            ]
            if failed:
                excluded["outside_filters"] += 1
                continue

            profile = self.db.get(CompanyProfile, snapshot.symbol)
            missing_evidence: list[dict[str, str]] = []
            for name in METRICS:
                if latest.get(name) is None:
                    missing_evidence.append({"field": name, "reason": "not_reported_for_period"})
            for name, cell in cells.items():
                if cell["status"] != "ok":
                    missing_evidence.append(
                        {
                            "field": name,
                            "reason": cell["status"]
                            + (f": {', '.join(cell['missing'])}" if cell["missing"] else ""),
                        }
                    )
            sort_values = {
                "revenue": latest.get("revenue"),
                "net_margin": _ok_ratio(cells, "net_margin"),
                "liabilities_to_equity": _ok_ratio(cells, "liabilities_to_equity"),
                "current_ratio": _ok_ratio(cells, "current_ratio"),
                "revenue_growth": _ok_ratio(cells, "revenue_growth"),
            }
            rows.append(
                {
                    "symbol": snapshot.symbol,
                    "name": profile.name if profile else snapshot.symbol,
                    "cik": snapshot.cik,
                    "latest_period": latest.get("period_end"),
                    "metrics": {
                        name: latest.get(name)
                        for name in (
                            "revenue",
                            "gross_profit",
                            "operating_income",
                            "net_income",
                            "eps_diluted",
                            "assets",
                            "liabilities",
                            "equity",
                            "operating_cash_flow",
                            "capex",
                        )
                    },
                    "ratios": {
                        name: {"value": cell["value"], "status": cell["status"]}
                        for name, cell in cells.items()
                        if name
                        in {
                            "gross_margin",
                            "net_margin",
                            "return_on_equity",
                            "liabilities_to_equity",
                            "current_ratio",
                            "revenue_growth",
                        }
                    },
                    "missing": missing_evidence,
                    "source": {
                        "provider": sec.meta.id,
                        "snapshot_id": snapshot.id,
                        "content_hash": snapshot.content_hash,
                        "retrieved_at": iso_utc(snapshot.retrieved_at),
                        "source_url": snapshot.source_url,
                    },
                    "_sort_value": sort_values.get(sort),
                }
            )

        with_values = [row for row in rows if row["_sort_value"] is not None]
        without_values = [row for row in rows if row["_sort_value"] is None]
        with_values.sort(key=lambda row: row["_sort_value"], reverse=order == "desc")
        selected = (with_values + without_values)[:limit]
        for row in selected:
            row.pop("_sort_value", None)

        last_ingestion = max((snapshot.retrieved_at for snapshot in snapshots), default=None)
        now = datetime.now(UTC)
        warnings = [
            "Not SEC-wide: coverage is limited to companies whose SEC XBRL facts are already "
            f"stored in this database ({len(snapshots)} company snapshot(s)).",
            "Missing values are excluded from a filter, never treated as zero.",
        ]
        if errors:
            warnings.append("Some companies could not be normalized and are listed in errors.")
        return {
            "data": {
                "universe": {
                    "company_count": len(snapshots),
                    "last_ingestion_at": iso_utc(last_ingestion),
                    "source": "Stored SEC EDGAR XBRL company-facts snapshots",
                    "coverage_statement": (
                        "Not SEC-wide. Only companies fetched and stored by this deployment are "
                        "screenable; absence from the result does not mean a company does not exist."
                    ),
                    "supported_metrics": sorted(METRICS),
                    "supported_ratios": [
                        "gross_margin",
                        "net_margin",
                        "return_on_equity",
                        "liabilities_to_equity",
                        "current_ratio",
                        "revenue_growth",
                    ],
                },
                "filters": {
                    "min_revenue": min_revenue,
                    "min_net_margin": min_net_margin,
                    "max_liabilities_to_equity": max_liabilities_to_equity,
                    "min_current_ratio": min_current_ratio,
                    "min_revenue_growth": min_revenue_growth,
                    "sort": sort,
                    "order": order,
                    "limit": limit,
                },
                "matched": len(rows),
                "returned": len(selected),
                "excluded": excluded,
                "rows": selected,
                "errors": errors,
            },
            "meta": {
                "provider": sec.meta.id,
                "provider_name": sec.meta.name,
                "dataset": "company.screener",
                "instrument": None,
                "retrieved_at": iso_utc(last_ingestion or now),
                "served_at": iso_utc(now),
                "observation_start": None,
                "observation_end": iso_utc(last_ingestion) if last_ingestion else None,
                "currency": "USD",
                "units": "mixed",
                "frequency": "annual",
                "update_frequency": "when filed with the SEC",
                "delay": "public_record",
                "is_live": False,
                "cache": "db_snapshot",
                "quality": {"status": "ok" if not errors else "partial"},
                "warnings": warnings,
                "license": _license(),
                "provider_homepage": sec.meta.homepage,
            },
        }


# ------------------------------------------------------------------ normalise
def _series(
    gaap: dict[str, Any],
    concept: str,
    unit: str,
    forms: set[str],
    duration_days: tuple[int, int] | None,
) -> list[dict[str, Any]]:
    node = gaap.get(concept) or {}
    rows = ((node.get("units") or {}).get(unit)) or []
    by_end: dict[str, dict[str, Any]] = {}
    values_seen: dict[str, set[float]] = {}
    filings_seen: dict[str, set[str]] = {}
    for row in rows:
        if row.get("form") not in forms:
            continue
        end = row.get("end")
        value = row.get("val")
        if not end or value is None:
            continue
        start = row.get("start")
        if duration_days is None:
            # Instant balance-sheet facts must not carry a duration.
            if start:
                continue
        else:
            if not start:
                continue
            try:
                start_date = datetime.strptime(str(start), "%Y-%m-%d").date()
                end_date = datetime.strptime(str(end), "%Y-%m-%d").date()
            except ValueError:
                continue
            days = (end_date - start_date).days + 1
            if not (duration_days[0] <= days <= duration_days[1]):
                continue
        values_seen.setdefault(end, set()).add(float(value))
        filings_seen.setdefault(end, set()).add(str(row.get("filed") or ""))
        previous = by_end.get(end)
        if previous is None or str(row.get("filed") or "") > str(previous.get("filed") or ""):
            by_end[end] = row
    series: list[dict[str, Any]] = []
    for key in sorted(by_end, reverse=True):
        chosen = dict(by_end[key])
        # A fact repeated identically in later comparative filings is not a
        # revision. Count only filings that reported a different value, so a
        # restatement label is never applied to an unchanged figure.
        chosen["revisions"] = max(len(values_seen.get(key) or {1}) - 1, 0)
        chosen["filings"] = len(filings_seen.get(key) or {""})
        start = chosen.get("start")
        chosen["period_days"] = None
        if start:
            try:
                chosen["period_days"] = (
                    datetime.strptime(str(chosen["end"]), "%Y-%m-%d").date()
                    - datetime.strptime(str(start), "%Y-%m-%d").date()
                ).days + 1
            except ValueError:
                chosen["period_days"] = None
        series.append(chosen)
    return series


def normalize_statements(payload: dict[str, Any], period: str = "annual", limit: int = 6) -> dict[str, Any]:
    forms = PERIOD_FORMS.get(period, PERIOD_FORMS["annual"])
    gaap = ((payload.get("facts") or {}).get("us-gaap")) or {}
    metrics: dict[str, Any] = {}
    duration_days = None if period == "annual" else (60, 120)
    if period == "annual":
        duration_days = (300, 430)
    for name, (concepts, unit) in METRICS.items():
        metric_duration = None if name in INSTANT_METRICS else duration_days
        chosen: tuple[str, list[dict[str, Any]]] | None = None
        for concept in concepts:
            rows = _series(gaap, concept, unit, forms, metric_duration)
            if not rows:
                continue
            # Companies migrate between XBRL concepts. Prefer the concept with
            # the most recent period instead of the first one that ever had
            # data, which could silently pin a metric to a stale tag.
            if chosen is None or str(rows[0]["end"]) > str(chosen[1][0]["end"]):
                chosen = (concept, rows)
        if chosen is None:
            continue
        concept, rows = chosen
        metrics[name] = {
            "concept": concept,
            "unit": unit,
            "rows": [
                {
                    "period_start": row.get("start"),
                    "period_end": row["end"],
                    "period_days": row.get("period_days"),
                    "value": float(row["val"]),
                    # SEC fy/fp describe the filing context and can refer
                    # to the filing year, not the period; period_end is
                    # authoritative.
                    "sec_fy": row.get("fy"),
                    "sec_fp": row.get("fp"),
                    "form": row.get("form"),
                    "filed": row.get("filed"),
                    "frame": row.get("frame"),
                    # Number of later filings that reported a different value
                    # for this period end (0 means every repeat was identical);
                    # the latest filed value is the one used here.
                    "revisions": row.get("revisions", 0),
                    "filings": row.get("filings", 1),
                }
                for row in rows[: max(limit, 1)]
            ],
        }

    units_seen: set[str] = set()
    for concepts, _unit in METRICS.values():
        for concept in concepts:
            units_seen.update(((gaap.get(concept) or {}).get("units") or {}).keys())
    monetary_units = sorted(units_seen & CURRENCY_UNITS)
    non_usd = sorted(unit for unit in monetary_units if unit != "USD")

    period_ends = sorted(
        {row["period_end"] for metric in metrics.values() for row in metric["rows"]},
        reverse=True,
    )[:limit]
    table: list[dict[str, Any]] = []
    for period_end in period_ends:
        row: dict[str, Any] = {"period_end": period_end}
        start: str | None = None
        days: int | None = None
        for name in METRICS:
            metric = metrics.get(name)
            match = (
                next((item for item in metric["rows"] if item["period_end"] == period_end), None)
                if metric
                else None
            )
            row[name] = match["value"] if match else None
            if match and days is None and match.get("period_days"):
                days = match["period_days"]
                start = match.get("period_start")
        row["period_start"] = start
        row["period_days"] = days
        table.append(row)

    notes = [
        "As-reported US-GAAP XBRL facts from SEC filings; no estimates or adjustments.",
        "Q4 is generally not filed as a separate 10-Q; annual figures are the full fiscal year.",
        "A blank cell means the company did not report that metric for the period.",
        "Periods are identified by period_end. SEC fy/fp fields describe the filing "
        "context and may refer to the filing year rather than the data period.",
    ]
    if non_usd:
        notes.append(
            "Tracked facts are also reported in "
            + ", ".join(non_usd)
            + "; Klurien displays USD facts only and does not convert currencies."
        )
    if any((row.get("revisions") or 0) > 0 for metric in metrics.values() for row in metric["rows"]):
        notes.append(
            "At least one period end was reported with a different value by more than one "
            "filing. The latest filed value is used and the number of value changes is "
            "preserved on each fact."
        )

    return {
        "period": period,
        "entity_name": payload.get("entityName"),
        "metrics": metrics,
        "periods": period_ends,
        "table": table,
        "coverage": {name: len(metric["rows"]) for name, metric in metrics.items()},
        "reporting_units": monetary_units,
        "non_usd_units": non_usd,
        "notes": notes,
    }


# -------------------------------------------------------------------- ratios
def comparison_status(period_ends: list[str]) -> dict[str, Any]:
    """Describe whether compared companies actually cover the same period."""
    unique = sorted({value for value in period_ends if value})
    if not unique:
        return {
            "status": "unknown",
            "period_ends": [],
            "span_days": None,
            "latest_period": None,
            "warning": "No reporting period was available for the loaded companies.",
        }
    if len(unique) == 1:
        return {
            "status": "same_period",
            "period_ends": unique,
            "span_days": 0,
            "latest_period": unique[0],
            "warning": None,
        }
    try:
        dates = [datetime.strptime(value, "%Y-%m-%d").date() for value in unique]
    except ValueError:
        return {
            "status": "different_periods",
            "period_ends": unique,
            "span_days": None,
            "latest_period": unique[-1],
            "warning": "Compared companies report different, unparseable period ends.",
        }
    span = (max(dates) - min(dates)).days
    return {
        "status": "different_periods",
        "period_ends": unique,
        "span_days": span,
        "latest_period": unique[-1],
        "warning": (
            f"Compared companies report different period ends ({', '.join(unique)}; "
            f"{span} days apart). Columns are not the same reporting period."
        ),
    }


def comparability_report(companies: list[dict[str, Any]], period: str) -> dict[str, Any]:
    """Assess whether loaded companies can be compared without misleading users.

    Period end is only the first comparability dimension. Fiscal-year ends,
    reporting-period lengths, currency, accounting taxonomy and restated facts
    all change what a number means. Everything this function cannot verify is
    reported as unknown rather than assumed compatible.
    """
    report = comparison_status(
        [str(item["latest_period"]) for item in companies if item.get("latest_period")]
    )
    warnings: list[str] = []
    if report.get("warning"):
        warnings.append(str(report["warning"]))

    fiscal_year_ends = {
        item["symbol"]: item.get("fiscal_year_end") for item in companies if item.get("fiscal_year_end")
    }
    distinct_fye = sorted({str(value) for value in fiscal_year_ends.values()})
    if len(distinct_fye) <= 1:
        fiscal_year_end_status = "same" if distinct_fye else "unknown"
    else:
        fiscal_year_end_status = "different"
        warnings.append(
            "Fiscal year ends differ ("
            + ", ".join(f"{symbol} {value}" for symbol, value in fiscal_year_ends.items())
            + "). Same period-end labels still cover different fiscal calendars and seasonality."
        )

    period_lengths = {
        item["symbol"]: item.get("latest_period_days") for item in companies if item.get("latest_period_days")
    }
    length_values = list(period_lengths.values())
    if len(length_values) >= 2:
        spread = max(length_values) - min(length_values)
        if spread > 10:
            period_length_status = "different"
            warnings.append(
                "Reporting-period lengths differ by "
                f"{spread} days ("
                + ", ".join(f"{symbol} {days}d" for symbol, days in period_lengths.items())
                + "). A 52/53-week year or a transition period is not a calendar-equivalent period."
            )
        else:
            period_length_status = "same_within_10_days"
    else:
        period_length_status = "unknown"

    currency_by_company = {item["symbol"]: item.get("reporting_units") or ["USD"] for item in companies}
    non_usd = sorted(
        {
            unit
            for units in currency_by_company.values()
            for unit in units
            if unit in CURRENCY_UNITS and unit != "USD"
        }
    )
    if non_usd:
        currency_status = "non_usd_reported"
        warnings.append(
            "Some tracked facts are reported in "
            + ", ".join(non_usd)
            + ". Klurien does not convert currencies; only USD facts are displayed, so "
            "non-USD line items remain missing rather than being converted."
        )
    else:
        currency_status = "usd"

    restatements: list[dict[str, Any]] = []
    for item in companies:
        for name, metric in (item.get("metric_series") or {}).items():
            for row in metric.get("rows") or []:
                if (row.get("revisions") or 0) > 0:
                    restatements.append(
                        {
                            "symbol": item["symbol"],
                            "metric": name,
                            "period_end": row.get("period_end"),
                            "revisions": row.get("revisions"),
                            "latest_filed": row.get("filed"),
                        }
                    )
    if restatements:
        warnings.append(
            f"{len(restatements)} period fact(s) changed value between filings. "
            "The latest filed value is used; the number of value changes is preserved "
            "on each fact."
        )

    if period == "quarterly":
        warnings.append(
            "Quarterly view: Q4 is generally not filed as a separate 10-Q, so quarterly "
            "series can skip the fourth quarter. Annual and quarterly measurements are "
            "never mixed in one comparison."
        )

    return {
        **report,
        "period_basis": period,
        "fiscal_year_ends": fiscal_year_ends,
        "fiscal_year_end_status": fiscal_year_end_status,
        "period_lengths_days": period_lengths,
        "period_length_status": period_length_status,
        "currency": {
            "display": "USD",
            "reported_units": currency_by_company,
            "status": currency_status,
        },
        "accounting_standard": "us-gaap",
        "accounting_standard_note": (
            "Only the SEC us-gaap taxonomy is read. IFRS filers and non-SEC companies are "
            "outside this dataset."
        ),
        "restatements": restatements,
        "restatement_policy": "latest_filed_value_used",
        "warnings": warnings,
    }


def _ok_ratio(cells: dict[str, Any], name: str) -> float | None:
    cell = cells.get(name)
    return cell["value"] if cell and cell["status"] == "ok" else None


def _fact_for(metrics: dict[str, Any], name: str, period_end: str) -> dict[str, Any] | None:
    """Return one as-reported fact and its XBRL trail for an exact period."""
    metric = metrics.get(name)
    if not metric:
        return None
    row = next((item for item in metric["rows"] if item["period_end"] == period_end), None)
    if row is None:
        return None
    return {
        "metric": name,
        "value": row["value"],
        "concept": metric["concept"],
        "period_end": row["period_end"],
        "form": row.get("form"),
        "filed": row.get("filed"),
        "sec_fy": row.get("sec_fy"),
        "sec_fp": row.get("sec_fp"),
    }


def _divide(numerator: float, denominator: float) -> tuple[float | None, str, str | None]:
    if denominator == 0:
        return None, "undefined", "Denominator is zero; the ratio is undefined."
    if denominator < 0:
        return (
            None,
            "not_meaningful",
            "Denominator is negative; the ratio is not meaningful.",
        )
    return numerator / denominator, "ok", None


def _compute_ratio(
    definition: dict[str, Any],
    metrics: dict[str, Any],
    period_end: str,
    prior_period_end: str | None,
) -> dict[str, Any]:
    inputs: list[dict[str, Any]] = []
    missing: list[str] = []
    facts: dict[str, dict[str, Any]] = {}
    for name in definition["requires"]:
        fact = _fact_for(metrics, name, period_end)
        if fact is None:
            missing.append(name)
            continue
        fact["relationship"] = "current_period"
        facts[name] = fact
        inputs.append(fact)

    prior: dict[str, dict[str, Any]] = {}
    if definition.get("requires_prior"):
        if prior_period_end is None:
            missing.extend(f"{name}:prior_period" for name in definition["requires"])
        else:
            for name in definition["requires"]:
                fact = _fact_for(metrics, name, prior_period_end)
                if fact is None:
                    missing.append(f"{name}:prior_period")
                    continue
                fact["relationship"] = "prior_period"
                prior[name] = fact
                inputs.append(fact)

    if missing:
        return {
            "value": None,
            "status": "missing_inputs",
            "formula": definition["formula"],
            "unit": definition["unit"],
            "inputs": inputs,
            "missing": missing,
            "note": "At least one required as-reported fact is missing for this period.",
        }

    def value(name: str, source: dict[str, dict[str, Any]] = facts) -> float:
        return float(source[name]["value"])

    ratio_id = definition["id"]
    value_out: float | None = None
    status = "ok"
    note: str | None = None

    if ratio_id == "gross_margin":
        value_out, status, note = _divide(value("gross_profit"), value("revenue"))
    elif ratio_id == "operating_margin":
        value_out, status, note = _divide(value("operating_income"), value("revenue"))
    elif ratio_id == "net_margin":
        value_out, status, note = _divide(value("net_income"), value("revenue"))
    elif ratio_id == "operating_cash_flow_margin":
        value_out, status, note = _divide(value("operating_cash_flow"), value("revenue"))
    elif ratio_id == "free_cash_flow_margin":
        free_cash_flow = value("operating_cash_flow") - value("capex")
        value_out, status, note = _divide(free_cash_flow, value("revenue"))
    elif ratio_id == "return_on_assets":
        value_out, status, note = _divide(value("net_income"), value("assets"))
    elif ratio_id == "return_on_equity":
        value_out, status, note = _divide(value("net_income"), value("equity"))
    elif ratio_id == "liabilities_to_equity":
        value_out, status, note = _divide(value("liabilities"), value("equity"))
    elif ratio_id == "current_ratio":
        value_out, status, note = _divide(value("current_assets"), value("current_liabilities"))
    elif ratio_id == "quick_ratio":
        quick_assets = value("current_assets") - value("inventory")
        value_out, status, note = _divide(quick_assets, value("current_liabilities"))
    elif ratio_id == "asset_turnover":
        value_out, status, note = _divide(value("revenue"), value("assets"))
    elif ratio_id == "capex_intensity":
        value_out, status, note = _divide(value("capex"), value("revenue"))
    elif ratio_id == "dividend_payout":
        if value("net_income") <= 0:
            status = "not_meaningful"
            note = "Net income is zero or negative; payout is not meaningful."
        else:
            value_out, status, note = _divide(value("dividends_paid"), value("net_income"))
    elif ratio_id in {"revenue_growth", "net_income_growth", "eps_growth"}:
        metric_name = {
            "revenue_growth": "revenue",
            "net_income_growth": "net_income",
            "eps_growth": "eps_diluted",
        }[ratio_id]
        base = value(metric_name, prior)
        if base <= 0:
            status = "not_meaningful"
            note = "Prior-period base is zero or negative; growth is not meaningful."
        else:
            value_out, status, note = _divide(
                value(metric_name) - base,
                base,
            )
    else:  # pragma: no cover - definitions and branches are kept in sync
        raise AssertionError(f"Unhandled ratio definition: {ratio_id}")

    return {
        "value": value_out,
        "status": status,
        "formula": definition["formula"],
        "unit": definition["unit"],
        "inputs": inputs,
        "missing": missing,
        "note": note,
    }


def normalize_ratios(normalized: dict[str, Any]) -> dict[str, Any]:
    """Derive auditable ratios from the same normalised statement table.

    The function never reaches for another source and never fills an input.
    Each cell carries its formula and the exact XBRL facts used, including the
    prior-period fact for growth ratios.
    """
    metrics = normalized.get("metrics") or {}
    table = normalized.get("table") or []
    counts = {"ok": 0, "missing_inputs": 0, "undefined": 0, "not_meaningful": 0}
    periods: list[dict[str, Any]] = []
    for index, row in enumerate(table):
        period_end = str(row["period_end"])
        prior_period_end = str(table[index + 1]["period_end"]) if index + 1 < len(table) else None
        cells: dict[str, Any] = {}
        for definition in RATIO_DEFINITIONS:
            cell = _compute_ratio(definition, metrics, period_end, prior_period_end)
            cells[definition["id"]] = cell
            counts[cell["status"]] = counts.get(cell["status"], 0) + 1
        periods.append({"period_end": period_end, "ratios": cells})

    total = len(periods) * len(RATIO_DEFINITIONS)
    return {
        "version": RATIO_ENGINE_VERSION,
        "basis": "as_reported_xbrl_same_period",
        "definitions": RATIO_DEFINITIONS,
        "periods": periods,
        "coverage": {
            **counts,
            "total": total,
            "available": counts["ok"],
        },
        "notes": [
            "Ratios are derived, not reported: each value preserves its formula and the "
            "as-reported XBRL facts used for numerator and denominator.",
            "A ratio is calculated only when every input exists for the same period. "
            "Missing facts are listed, never zero-filled.",
            "Return on assets and equity, asset turnover and liabilities/equity use "
            "ending balance-sheet values from the same period; averages are not inferred.",
            "Growth compares the displayed period with the next displayed period. For "
            "quarterly data this is sequential period growth, not year-over-year growth.",
            "Free cash flow margin subtracts cash paid for property, plant and equipment "
            "from operating cash flow. Dividend payout is dividends paid / net income.",
            "Zero or negative denominators return undefined or not_meaningful rather "
            "than a misleading number.",
        ],
    }
