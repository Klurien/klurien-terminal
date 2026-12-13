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

from sqlalchemy import select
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
}

PERIOD_FORMS = {"annual": {"10-K"}, "quarterly": {"10-Q"}}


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
        return {
            "data": {
                "cik": profile.cik,
                "company": profile.name,
                **normalized,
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
                    ],
                },
            ),
        }


# ------------------------------------------------------------------ normalise
def _series(gaap: dict[str, Any], concept: str, unit: str, forms: set[str]) -> list[dict[str, Any]]:
    node = gaap.get(concept) or {}
    rows = ((node.get("units") or {}).get(unit)) or []
    by_end: dict[str, dict[str, Any]] = {}
    for row in rows:
        if row.get("form") not in forms:
            continue
        end = row.get("end")
        value = row.get("val")
        if not end or value is None:
            continue
        previous = by_end.get(end)
        if previous is None or str(row.get("filed") or "") > str(previous.get("filed") or ""):
            by_end[end] = row
    return [by_end[key] for key in sorted(by_end, reverse=True)]


def normalize_statements(payload: dict[str, Any], period: str = "annual", limit: int = 6) -> dict[str, Any]:
    forms = PERIOD_FORMS.get(period, PERIOD_FORMS["annual"])
    gaap = ((payload.get("facts") or {}).get("us-gaap")) or {}
    metrics: dict[str, Any] = {}
    for name, (concepts, unit) in METRICS.items():
        for concept in concepts:
            rows = _series(gaap, concept, unit, forms)
            if not rows:
                continue
            metrics[name] = {
                "concept": concept,
                "unit": unit,
                "rows": [
                    {
                        "period_end": row["end"],
                        "value": float(row["val"]),
                        # SEC fy/fp describe the filing context and can refer
                        # to the filing year, not the period; period_end is
                        # authoritative.
                        "sec_fy": row.get("fy"),
                        "sec_fp": row.get("fp"),
                        "form": row.get("form"),
                        "filed": row.get("filed"),
                        "frame": row.get("frame"),
                    }
                    for row in rows[: max(limit, 1)]
                ],
            }
            break

    period_ends = sorted(
        {row["period_end"] for metric in metrics.values() for row in metric["rows"]},
        reverse=True,
    )[:limit]
    table: list[dict[str, Any]] = []
    for period_end in period_ends:
        row: dict[str, Any] = {"period_end": period_end}
        for name in METRICS:
            metric = metrics.get(name)
            match = (
                next((item for item in metric["rows"] if item["period_end"] == period_end), None)
                if metric
                else None
            )
            row[name] = match["value"] if match else None
        table.append(row)

    return {
        "period": period,
        "entity_name": payload.get("entityName"),
        "metrics": metrics,
        "periods": period_ends,
        "table": table,
        "coverage": {name: len(metric["rows"]) for name, metric in metrics.items()},
        "notes": [
            "As-reported US-GAAP XBRL facts from SEC filings; no estimates or adjustments.",
            "Q4 is generally not filed as a separate 10-Q; annual figures are the full fiscal year.",
            "A blank cell means the company did not report that metric for the period.",
            "Periods are identified by period_end. SEC fy/fp fields describe the filing "
            "context and may refer to the filing year rather than the data period.",
        ],
    }
