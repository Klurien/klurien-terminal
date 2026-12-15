"""Research Reproducibility Engine.

Every run stores the question, inputs, dataset hashes, assumptions, engine
version, result and a content hash. New runs also pin the exact immutable
`bar_set` they consumed, so replay is deterministic even after live providers
add new bars. Live drift is reported separately from replay failure.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from app.models import BarSet, ResearchRun, ResearchRunSource, User
from app.providers.base import Bar, ProviderError
from app.services.auth import api_error, validate_symbol
from app.services.companies import CompanyService, comparability_report
from app.services.market import MarketService
from app.services.provenance import bars_content_hash, iso_utc
from app.services.quant import (
    ENGINE,
    ENGINE_VERSION,
    compute_for_version,
    report_markdown,
    result_hash,
)
from app.services.quant_lab import ANALYSES as LAB_ANALYSES
from app.services.quant_lab import (
    LAB_ENGINE,
    LAB_ENGINE_VERSION,
    compute_lab,
    compute_lab_for_version,
    lab_report_markdown,
)
from app.services.quant_lab import result_hash as lab_result_hash

MAX_SYMBOLS = 3
ALLOWED_INTERVALS = {"1d"}
ALLOWED_RANGES = {"1mo", "3mo", "6mo", "1y"}

COMPANY_ENGINE = "company-intelligence"
COMPANY_ENGINE_VERSION = "1.1.0"
MAX_COMPANY_SYMBOLS = 5


def company_report_markdown(
    title: str,
    period: str,
    companies: list[dict[str, Any]],
    comparability: dict[str, Any],
    sources: list[dict[str, Any]],
) -> str:
    lines = [
        f"# {title}",
        "",
        f"- Engine: `{COMPANY_ENGINE}` `{COMPANY_ENGINE_VERSION}`",
        f"- Reporting view: {period}",
        "- Basis: as-reported SEC XBRL; missing values are not filled",
        "",
    ]
    if comparability.get("warning"):
        lines += [f"> **Comparability:** {comparability['warning']}", ""]
    for company in companies:
        lines += [
            f"## {company.get('symbol')} · {company.get('name') or 'Unknown filer'}",
            "",
            f"- CIK: {company.get('cik') or '—'}",
            f"- Latest period: {company.get('latest_period') or '—'}",
            f"- Snapshot: `{(company.get('source') or {}).get('content_hash') or '—'}`",
            f"- Source: {(company.get('source') or {}).get('source_url') or 'SEC EDGAR'}",
            "",
        ]
    lines += ["## Sources", ""]
    for source in sources:
        lines.append(
            f"- {source['label']}: `{source.get('content_hash') or 'no hash'}` "
            f"({source.get('source_type')}, retrieved {source.get('retrieved_at') or '—'})"
        )
    lines += [
        "",
        "Ratios are derived from the same pinned snapshot. Formulas, inputs and "
        "calculation statuses are stored in the run result and are not summarised away here.",
    ]
    return "\n".join(lines)


def bars_from_envelope(envelope: dict[str, Any]) -> list[Bar]:
    bars: list[Bar] = []
    for row in envelope.get("data", {}).get("bars", []):
        raw_time = row.get("time")
        if isinstance(raw_time, int):
            moment = datetime.fromtimestamp(raw_time, tz=UTC)
        else:
            moment = datetime.fromisoformat(str(raw_time)).replace(tzinfo=UTC)
        bars.append(
            Bar(
                moment,
                float(row["open"]),
                float(row["high"]),
                float(row["low"]),
                float(row["close"]),
                volume=row.get("volume"),
                adj_close=row.get("adj_close"),
            )
        )
    return bars


def bars_from_barset(bar_set: BarSet) -> list[Bar]:
    return [
        Bar(
            row.ts,
            float(row.open),
            float(row.high),
            float(row.low),
            float(row.close),
            volume=float(row.volume) if row.volume is not None else None,
            adj_close=float(row.adj_close) if row.adj_close is not None else None,
        )
        for row in bar_set.bars
    ]


def dataset_hash(envelope: dict[str, Any]) -> str:
    symbol = str(envelope["data"]["symbol"])
    interval = str(envelope["data"]["interval"])
    time_format = str(envelope["meta"].get("bar_time_format") or "business_day")
    return bars_content_hash(symbol, interval, time_format, bars_from_envelope(envelope))


def _parse_retrieved(value: Any) -> datetime | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value
    return datetime.fromisoformat(str(value).replace("Z", "+00:00"))


def _check(
    *,
    symbol: str,
    expected: str | None,
    actual: str | None,
    bar_set_id: int | None,
    provider: str | None = None,
    observations: int | None = None,
    retrieved_at: str | None = None,
    detail: str | None = None,
) -> dict[str, Any]:
    return {
        "symbol": symbol,
        "bar_set_id": bar_set_id,
        "expected": expected,
        "actual": actual,
        "match": expected is not None and expected == actual,
        "provider": provider,
        "observations": observations,
        "retrieved_at": retrieved_at,
        "detail": detail,
    }


class ResearchService:
    def __init__(self, db: Session) -> None:
        self.db = db

    # ---------------------------------------------------------------- helpers
    def _owned(self, user: User, run_id: str) -> ResearchRun:
        try:
            identifier = uuid.UUID(run_id)
        except ValueError as exc:
            raise api_error(404, "research_run_not_found", "Research run not found.") from exc
        run = self.db.execute(
            select(ResearchRun)
            .where(ResearchRun.id == identifier, ResearchRun.user_id == user.id)
            .options(selectinload(ResearchRun.sources))
        ).scalar_one_or_none()
        if run is None:
            raise api_error(404, "research_run_not_found", "Research run not found.")
        return run

    @staticmethod
    def serialize(run: ResearchRun, include_result: bool = True) -> dict[str, Any]:
        return {
            "id": str(run.id),
            "kind": run.kind,
            "title": run.title,
            "question": run.question,
            "status": run.status,
            "engine": run.engine,
            "engine_version": run.engine_version,
            "model": {
                "provider": run.model_provider,
                "name": run.model_name,
                "prompt_version": run.prompt_version,
            },
            "assumptions": run.assumptions,
            "inputs": run.inputs,
            "dataset_hashes": list(run.dataset_hashes),
            "calculations": run.calculations,
            "result": run.result if include_result else None,
            "result_hash": run.result_hash,
            "report_markdown": run.report_markdown if include_result else None,
            "created_at": iso_utc(run.created_at),
            "verification": {
                "status": run.verification_status,
                "verified_at": iso_utc(run.verified_at),
                "hash": run.verification_hash,
                "detail": run.verification_detail,
            },
            "sources": [
                {
                    "label": source.label,
                    "source_type": source.source_type,
                    "provider": source.provider,
                    "reference": source.reference,
                    "content_hash": source.content_hash,
                    "retrieved_at": iso_utc(source.retrieved_at),
                    "bar_set_id": source.bar_set_id,
                }
                for source in run.sources
            ],
        }

    def _collect(
        self, symbols: list[str], interval: str, range_: str
    ) -> tuple[dict[str, list[Bar]], list[dict[str, Any]], list[str]]:
        market = MarketService(self.db)
        datasets: dict[str, list[Bar]] = {}
        sources: list[dict[str, Any]] = []
        hashes: list[str] = []
        for symbol in symbols:
            envelope = market.get_ohlcv(symbol, interval, range_)
            bars = bars_from_envelope(envelope)
            if not bars:
                raise ProviderError(
                    "no_data",
                    f"No usable bars for {symbol}.",
                    provider=envelope["meta"].get("provider", "unknown"),
                    status_code=404,
                )
            digest = dataset_hash(envelope)
            datasets[symbol] = bars
            hashes.append(digest)
            sources.append(
                {
                    "source_type": "market.ohlcv",
                    "label": symbol,
                    "provider": envelope["meta"].get("provider"),
                    "reference": f"{symbol}:{interval}:{range_}",
                    "content_hash": digest,
                    "retrieved_at": envelope["meta"].get("retrieved_at"),
                    "bar_set_id": envelope["meta"].get("bar_set_id"),
                }
            )
        return datasets, sources, hashes

    # ------------------------------------------------------------------ create
    def run_quant(
        self,
        user: User,
        symbols: list[str],
        interval: str,
        range_: str,
        title: str | None = None,
        question: str | None = None,
    ) -> dict[str, Any]:
        if interval not in ALLOWED_INTERVALS:
            raise api_error(422, "invalid_interval", f"Supported intervals: {sorted(ALLOWED_INTERVALS)}.")
        if range_ not in ALLOWED_RANGES:
            raise api_error(422, "invalid_range", f"Supported ranges: {sorted(ALLOWED_RANGES)}.")
        cleaned: list[str] = []
        for raw in symbols:
            symbol = validate_symbol(raw)
            if symbol not in cleaned:
                cleaned.append(symbol)
        if not cleaned:
            raise api_error(422, "invalid_symbols", "At least one symbol is required.")
        if len(cleaned) > MAX_SYMBOLS:
            raise api_error(422, "too_many_symbols", f"At most {MAX_SYMBOLS} symbols per run.")

        datasets, sources, hashes = self._collect(cleaned, interval, range_)
        result = compute_for_version(ENGINE_VERSION, datasets)
        digest = result_hash(result)
        inputs = {"symbols": cleaned, "interval": interval, "range": range_}
        run_title = (title or "").strip() or f"Quant analysis · {', '.join(cleaned)}"
        report = report_markdown(run_title, question, inputs, result, sources)

        run = ResearchRun(
            user_id=user.id,
            kind="quant_analysis",
            title=run_title,
            question=question,
            status="completed",
            engine=ENGINE,
            engine_version=ENGINE_VERSION,
            assumptions=result["assumptions"],
            inputs=inputs,
            dataset_hashes=hashes,
            calculations=result["calculations"],
            result=result,
            result_hash=digest,
            report_markdown=report,
        )
        run.sources = [
            ResearchRunSource(
                ordinal=index,
                source_type=source["source_type"],
                label=source["label"],
                provider=source["provider"],
                reference=source["reference"],
                content_hash=source["content_hash"],
                retrieved_at=_parse_retrieved(source["retrieved_at"]),
                bar_set_id=source["bar_set_id"],
            )
            for index, source in enumerate(sources)
        ]
        self.db.add(run)
        self.db.commit()
        self.db.refresh(run)
        return run

    def run_quant_lab(
        self,
        user: User,
        analysis: str,
        symbols: list[str],
        range_: str,
        params: dict[str, Any] | None = None,
        title: str | None = None,
        question: str | None = None,
    ) -> ResearchRun:
        if analysis not in LAB_ANALYSES:
            raise api_error(
                422,
                "invalid_analysis",
                f"Supported analyses: {sorted(LAB_ANALYSES)}.",
            )
        if range_ not in ALLOWED_RANGES:
            raise api_error(422, "invalid_range", f"Supported ranges: {sorted(ALLOWED_RANGES)}.")
        cleaned: list[str] = []
        for raw in symbols:
            symbol = validate_symbol(raw)
            if symbol not in cleaned:
                cleaned.append(symbol)
        if not cleaned:
            raise api_error(422, "invalid_symbols", "At least one symbol is required.")
        if len(cleaned) > MAX_SYMBOLS:
            raise api_error(422, "too_many_symbols", f"At most {MAX_SYMBOLS} symbols per run.")
        if analysis in {"correlation", "regression"} and len(cleaned) < 2:
            raise api_error(
                422,
                "insufficient_symbols",
                "Correlation and regression require at least two symbols.",
            )

        datasets, sources, hashes = self._collect(cleaned, "1d", range_)
        try:
            result = compute_lab(analysis, cleaned, params or {}, datasets)
        except ValueError as exc:
            raise api_error(422, "invalid_lab_configuration", str(exc)) from exc
        digest = lab_result_hash(result)
        inputs = {
            "analysis": analysis,
            "symbols": cleaned,
            "interval": "1d",
            "range": range_,
            "params": params or {},
        }
        run_title = (title or "").strip() or f"Quant lab · {analysis} · {', '.join(cleaned)}"
        report = lab_report_markdown(run_title, question, inputs, result, sources)

        run = ResearchRun(
            user_id=user.id,
            kind="quant_lab",
            title=run_title,
            question=question,
            status="completed",
            engine=LAB_ENGINE,
            engine_version=LAB_ENGINE_VERSION,
            assumptions=result["assumptions"],
            inputs=inputs,
            dataset_hashes=hashes,
            calculations=result["calculations"],
            result=result,
            result_hash=digest,
            report_markdown=report,
        )
        run.sources = [
            ResearchRunSource(
                ordinal=index,
                source_type=source["source_type"],
                label=source["label"],
                provider=source["provider"],
                reference=source["reference"],
                content_hash=source["content_hash"],
                retrieved_at=_parse_retrieved(source["retrieved_at"]),
                bar_set_id=source["bar_set_id"],
            )
            for index, source in enumerate(sources)
        ]
        self.db.add(run)
        self.db.commit()
        self.db.refresh(run)
        return run

    def run_company_snapshot(
        self,
        user: User,
        symbols: list[str],
        period: str = "annual",
        limit: int = 4,
        title: str | None = None,
    ) -> ResearchRun:
        if period not in {"annual", "quarterly"}:
            raise api_error(422, "invalid_period", "period must be annual or quarterly.")
        cleaned: list[str] = []
        for raw in symbols:
            symbol = validate_symbol(raw)
            if symbol not in cleaned:
                cleaned.append(symbol)
        if not cleaned:
            raise api_error(422, "invalid_symbols", "At least one symbol is required.")
        if len(cleaned) > MAX_COMPANY_SYMBOLS:
            raise api_error(
                422,
                "too_many_symbols",
                f"At most {MAX_COMPANY_SYMBOLS} company symbols per report.",
            )

        service = CompanyService(self.db)
        sources: list[dict[str, Any]] = []
        if len(cleaned) == 1:
            payload = service.statements(cleaned[0], period=period, limit=limit)
            data = payload["data"]
            meta = payload["meta"]
            latest_row = (data.get("table") or [{}])[0]
            latest = (data.get("periods") or [None])[0]
            companies = [
                {
                    "symbol": cleaned[0],
                    "name": data.get("company"),
                    "cik": data.get("cik"),
                    "fiscal_year_end": data.get("fiscal_year_end"),
                    "latest_period": latest,
                    "latest_period_start": latest_row.get("period_start"),
                    "latest_period_days": latest_row.get("period_days"),
                    "table": data.get("table"),
                    "metric_series": data.get("metrics"),
                    "reporting_units": data.get("reporting_units") or ["USD"],
                    "ratio_engine": data.get("ratio_engine"),
                    "source": {
                        "provider": meta.get("provider"),
                        "content_hash": meta.get("content_hash"),
                        "retrieved_at": meta.get("retrieved_at"),
                        "source_url": meta.get("source_url"),
                    },
                }
            ]
            comparability = comparability_report(companies, period)
            ratio_engine = data.get("ratio_engine") or {}
            warnings = list(meta.get("warnings") or [])
            sources.append(
                {
                    "source_type": "company.xbrl_snapshot",
                    "label": cleaned[0],
                    "provider": meta.get("provider"),
                    "reference": meta.get("source_url"),
                    "content_hash": meta.get("content_hash"),
                    "retrieved_at": meta.get("retrieved_at"),
                    "bar_set_id": None,
                }
            )
        else:
            payload = service.compare(cleaned, period=period, limit=limit)
            data = payload["data"]
            meta = payload["meta"]
            companies = data["companies"]
            comparability = data["comparability"]
            ratio_engine = data.get("ratio_engine") or {}
            warnings = list(meta.get("warnings") or [])
            for company in companies:
                source = company.get("source") or {}
                sources.append(
                    {
                        "source_type": "company.xbrl_snapshot",
                        "label": company["symbol"],
                        "provider": source.get("provider"),
                        "reference": source.get("source_url"),
                        "content_hash": source.get("content_hash"),
                        "retrieved_at": source.get("retrieved_at"),
                        "bar_set_id": None,
                    }
                )

        hashes: list[str] = []
        for source in sources:
            digest = source.get("content_hash")
            if digest and digest not in hashes:
                hashes.append(digest)

        result = {
            "mode": "single_company" if len(cleaned) == 1 else "comparison",
            "period": period,
            "limit": limit,
            "companies": companies,
            "comparability": comparability,
            "ratio_engine": ratio_engine,
            "warnings": warnings,
        }
        digest = result_hash(result)
        run_title = (title or "").strip() or (f"Company report · {', '.join(cleaned)} · {period}")
        assumptions = {
            "period_basis": "fiscal_period_end_as_reported",
            "currency": "USD as reported by the company",
            "missing_values": "not_filled",
            "ratio_basis": "as_reported_xbrl_same_period",
        }
        inputs = {"symbols": cleaned, "period": period, "limit": limit}
        calculations = [
            {
                "engine": "ratio",
                "version": ratio_engine.get("version"),
                "definitions": ratio_engine.get("definitions") or [],
            },
            {
                "engine": COMPANY_ENGINE,
                "version": COMPANY_ENGINE_VERSION,
                "comparability": comparability,
            },
        ]
        report = company_report_markdown(run_title, period, companies, comparability, sources)
        run = ResearchRun(
            user_id=user.id,
            kind="company_snapshot",
            title=run_title,
            question=None,
            status="completed",
            engine=COMPANY_ENGINE,
            engine_version=COMPANY_ENGINE_VERSION,
            assumptions=assumptions,
            inputs=inputs,
            dataset_hashes=hashes,
            calculations=calculations,
            result=result,
            result_hash=digest,
            report_markdown=report,
        )
        run.sources = [
            ResearchRunSource(
                ordinal=index,
                source_type=source["source_type"],
                label=source["label"],
                provider=source["provider"],
                reference=source["reference"],
                content_hash=source["content_hash"],
                retrieved_at=_parse_retrieved(source["retrieved_at"]),
                bar_set_id=None,
            )
            for index, source in enumerate(sources)
        ]
        self.db.add(run)
        self.db.commit()
        self.db.refresh(run)
        return run

    # ------------------------------------------------------------------- read
    def list_runs(self, user: User, limit: int = 20, offset: int = 0) -> list[ResearchRun]:
        return list(
            self.db.execute(
                select(ResearchRun)
                .where(ResearchRun.user_id == user.id)
                .options(selectinload(ResearchRun.sources))
                .order_by(ResearchRun.created_at.desc())
                .offset(offset)
                .limit(limit)
            ).scalars()
        )

    def get_run(self, user: User, run_id: str) -> ResearchRun:
        return self._owned(user, run_id)

    # ------------------------------------------------------------- replay/live
    def _hash_result(self, run: ResearchRun, result: dict[str, Any]) -> str:
        return lab_result_hash(result) if run.kind == "quant_lab" else result_hash(result)

    def _recompute(self, run: ResearchRun, datasets: dict[str, list[Bar]]) -> dict[str, Any]:
        if run.kind == "quant_lab":
            symbols = [str(item) for item in run.inputs.get("symbols") or []]
            params = run.inputs.get("params") or {}
            return compute_lab_for_version(
                run.engine_version,
                str(run.inputs.get("analysis") or ""),
                symbols,
                params,
                datasets,
            )
        return compute_for_version(run.engine_version, datasets)

    def _snapshot_replay(self, run: ResearchRun) -> dict[str, Any]:
        sources = [source for source in run.sources if source.source_type == "market.ohlcv"]
        identifiers = [source.bar_set_id for source in sources if source.bar_set_id is not None]
        bar_sets: dict[int, BarSet] = {}
        if identifiers:
            rows = (
                self.db.execute(
                    select(BarSet).where(BarSet.id.in_(identifiers)).options(selectinload(BarSet.bars))
                )
                .scalars()
                .all()
            )
            bar_sets = {row.id: row for row in rows}

        datasets: dict[str, list[Bar]] = {}
        checks: list[dict[str, Any]] = []
        missing = False
        mismatch = False
        for source in sources:
            if source.bar_set_id is None:
                missing = True
                checks.append(
                    _check(
                        symbol=source.label,
                        expected=source.content_hash,
                        actual=None,
                        bar_set_id=None,
                        detail="No pinned snapshot for this dataset (legacy run or removed snapshot).",
                    )
                )
                continue
            bar_set = bar_sets.get(source.bar_set_id)
            if bar_set is None:
                missing = True
                checks.append(
                    _check(
                        symbol=source.label,
                        expected=source.content_hash,
                        actual=None,
                        bar_set_id=source.bar_set_id,
                        detail="Pinned snapshot no longer exists.",
                    )
                )
                continue
            bars = bars_from_barset(bar_set)
            actual = bars_content_hash(
                bar_set.symbol,
                bar_set.interval,
                str((bar_set.meta or {}).get("bar_time_format") or "business_day"),
                bars,
            )
            match = actual == source.content_hash
            mismatch = mismatch or not match
            if match:
                datasets[source.label] = bars
            checks.append(
                _check(
                    symbol=source.label,
                    expected=source.content_hash,
                    actual=actual,
                    bar_set_id=bar_set.id,
                    provider=bar_set.provider,
                    observations=len(bars),
                    retrieved_at=iso_utc(bar_set.retrieved_at),
                )
            )

        recomputed_hash: str | None = None
        if missing:
            status = "missing"
        elif mismatch:
            status = "hash_mismatch"
        elif not datasets:
            status = "missing"
        else:
            try:
                recomputed = self._recompute(run, datasets)
            except ValueError as exc:
                status = "unsupported_engine"
                detail = str(exc)
            else:
                recomputed_hash = self._hash_result(run, recomputed)
                status = "reproduced" if recomputed_hash == run.result_hash else "calculation_mismatch"
                detail = None
            if status == "unsupported_engine":
                return {
                    "status": status,
                    "detail": detail,
                    "engine_version": run.engine_version,
                    "expected_result_hash": run.result_hash,
                    "recomputed_result_hash": None,
                    "datasets": checks,
                }

        return {
            "status": status,
            "engine_version": run.engine_version,
            "expected_result_hash": run.result_hash,
            "recomputed_result_hash": recomputed_hash,
            "datasets": checks,
        }

    def _live_check(self, run: ResearchRun) -> dict[str, Any]:
        interval = str(run.inputs.get("interval"))
        range_ = str(run.inputs.get("range"))
        symbols = [str(item) for item in run.inputs.get("symbols") or []]
        try:
            datasets, sources, _ = self._collect(symbols, interval, range_)
        except ProviderError as exc:
            return {
                "status": "unavailable",
                "detail": f"{exc.code}: {exc.message}",
                "datasets": [],
            }

        expected = {source.label: source.content_hash for source in run.sources}
        checks = [
            _check(
                symbol=source["label"],
                expected=expected.get(source["label"]),
                actual=source["content_hash"],
                bar_set_id=source["bar_set_id"],
                provider=source["provider"],
                observations=len(datasets.get(source["label"], [])),
                retrieved_at=source["retrieved_at"],
            )
            for source in sources
        ]
        dataset_ok = all(check["match"] for check in checks) and set(expected) == {
            check["symbol"] for check in checks
        }
        if not dataset_ok:
            return {"status": "drifted", "datasets": checks}

        try:
            recomputed = self._recompute(run, datasets)
        except ValueError as exc:
            return {
                "status": "calculation_mismatch",
                "detail": str(exc),
                "datasets": checks,
            }
        recomputed_hash = self._hash_result(run, recomputed)
        return {
            "status": "unchanged" if recomputed_hash == run.result_hash else "calculation_mismatch",
            "recomputed_result_hash": recomputed_hash,
            "datasets": checks,
        }

    def _company_integrity(self, run: ResearchRun) -> dict[str, Any]:
        """Check that a stored company report has not been altered.

        This is hash integrity over the stored result and recorded source
        hashes. It deliberately does not refetch SEC facts, because a new
        filing would change them and this report is meant to remain the
        original evidence.
        """
        recomputed_hash = result_hash(run.result or {})
        recorded = set(run.dataset_hashes or [])
        source_hashes = {source.content_hash for source in run.sources if source.content_hash}
        missing = sorted(recorded - source_hashes)
        sources = [
            {
                "label": source.label,
                "reference": source.reference,
                "content_hash": source.content_hash,
                "retrieved_at": iso_utc(source.retrieved_at),
                "hash_recorded_in_dataset": source.content_hash in recorded,
            }
            for source in run.sources
        ]
        if recomputed_hash != run.result_hash:
            status = "result_hash_mismatch"
        elif missing:
            status = "source_hash_missing"
        else:
            status = "integrity_verified"
        return {
            "status": status,
            "mode": "stored_result_integrity",
            "expected_result_hash": run.result_hash,
            "recomputed_result_hash": recomputed_hash,
            "sources": sources,
            "missing_source_hashes": missing,
            "note": (
                "Integrity check of the stored report and its recorded SEC snapshot hashes. "
                "SEC facts are not refetched, so this does not assert provider accuracy or "
                "that a newer filing would report the same values."
            ),
        }

    # ----------------------------------------------------------------- verify
    def verify(self, user: User, run_id: str, include_live: bool = True) -> dict[str, Any]:
        run = self._owned(user, run_id)
        if run.kind == "company_snapshot":
            integrity = self._company_integrity(run)
            status = str(integrity["status"])
            run.verification_status = status
            run.verified_at = datetime.now(UTC)
            run.verification_hash = integrity["recomputed_result_hash"]
            run.verification_detail = {"mode": integrity["mode"], "integrity": integrity}
            self.db.commit()
            self.db.refresh(run)
            return {
                "run": self.serialize(run),
                "verification": {
                    "status": status,
                    "checked_at": iso_utc(run.verified_at),
                    "mode": integrity["mode"],
                    "engine_version": run.engine_version,
                    "expected_result_hash": run.result_hash,
                    "recomputed_result_hash": integrity["recomputed_result_hash"],
                    "snapshot": None,
                    "live": None,
                    "integrity": integrity,
                    "dataset_checks": [],
                    "dataset_hashes": list(run.dataset_hashes),
                    "detail": integrity["note"],
                },
            }
        if run.kind not in {"quant_analysis", "quant_lab"}:
            raise api_error(409, "unsupported_verification", "Only quant and company runs can be verified.")

        snapshot = self._snapshot_replay(run)
        pinned = any(source.bar_set_id is not None for source in run.sources)
        live = self._live_check(run) if include_live else {"status": "skipped", "datasets": []}

        if not pinned:
            # Legacy runs created before snapshot pinning: replay is impossible,
            # so the live refetch is the only evidence available.
            if live["status"] == "unavailable":
                status = "unavailable"
                verification_hash = None
            elif live["status"] == "drifted":
                status = "dataset_drift"
                verification_hash = None
            elif live["status"] == "calculation_mismatch":
                status = "calculation_mismatch"
                verification_hash = live.get("recomputed_result_hash")
            elif live["status"] == "unchanged":
                status = "verified"
                verification_hash = live.get("recomputed_result_hash")
            else:
                status = "not_checked"
                verification_hash = None
            detail = live.get("detail")
        else:
            snapshot_status = snapshot["status"]
            if snapshot_status == "missing":
                status, verification_hash = "snapshot_missing", None
            elif snapshot_status == "hash_mismatch":
                status, verification_hash = "dataset_drift", None
            elif snapshot_status == "unsupported_engine":
                status, verification_hash = "unsupported_engine", None
            elif snapshot_status == "calculation_mismatch":
                status, verification_hash = "calculation_mismatch", snapshot["recomputed_result_hash"]
            elif live["status"] == "drifted":
                status, verification_hash = "verified_with_drift", snapshot["recomputed_result_hash"]
            elif live["status"] in {"unavailable", "skipped"}:
                status, verification_hash = "verified_snapshot_only", snapshot["recomputed_result_hash"]
            elif live["status"] == "calculation_mismatch":
                status, verification_hash = "calculation_mismatch", live.get("recomputed_result_hash")
            else:
                status, verification_hash = "verified", snapshot["recomputed_result_hash"]
            detail = snapshot.get("detail") or live.get("detail")

        run.verification_status = status
        run.verified_at = datetime.now(UTC)
        run.verification_hash = verification_hash
        run.verification_detail = {
            "mode": "snapshot+live" if include_live else "snapshot",
            "snapshot": snapshot,
            "live": live,
        }
        self.db.commit()
        self.db.refresh(run)

        return {
            "run": self.serialize(run),
            "verification": {
                "status": status,
                "checked_at": iso_utc(run.verified_at),
                "mode": "snapshot+live" if include_live else "snapshot",
                "engine_version": run.engine_version,
                "expected_result_hash": run.result_hash,
                "recomputed_result_hash": snapshot.get("recomputed_result_hash")
                or live.get("recomputed_result_hash"),
                "snapshot": snapshot,
                "live": live,
                # Kept for clients written against the first verification API.
                "dataset_checks": snapshot["datasets"] if pinned else live.get("datasets", []),
                "dataset_hashes": list(run.dataset_hashes),
                "detail": detail,
            },
        }
