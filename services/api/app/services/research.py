"""Research Reproducibility Engine.

A run stores the question, inputs, dataset hashes, assumptions, engine/model
versions, calculations, result and a content hash. Verification refetches the
same inputs and reports whether the dataset and the calculation still match.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from app.models import ResearchRun, ResearchRunSource, User
from app.providers.base import Bar, ProviderError
from app.services.auth import api_error, validate_symbol
from app.services.market import MarketService
from app.services.provenance import bars_content_hash, iso_utc
from app.services.quant import (
    ASSUMPTIONS,
    CALCULATIONS,
    ENGINE,
    ENGINE_VERSION,
    compute_quant,
    report_markdown,
    result_hash,
)

MAX_SYMBOLS = 3
ALLOWED_INTERVALS = {"1d"}
ALLOWED_RANGES = {"1mo", "3mo", "6mo", "1y"}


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


def dataset_hash(envelope: dict[str, Any]) -> str:
    symbol = str(envelope["data"]["symbol"])
    interval = str(envelope["data"]["interval"])
    time_format = str(envelope["meta"].get("bar_time_format") or "business_day")
    return bars_content_hash(symbol, interval, time_format, bars_from_envelope(envelope))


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
            },
            "sources": [
                {
                    "label": source.label,
                    "source_type": source.source_type,
                    "provider": source.provider,
                    "reference": source.reference,
                    "content_hash": source.content_hash,
                    "retrieved_at": iso_utc(source.retrieved_at),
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
        result = compute_quant(datasets)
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
            assumptions=ASSUMPTIONS,
            inputs=inputs,
            dataset_hashes=hashes,
            calculations=CALCULATIONS,
            result=result,
            result_hash=digest,
            report_markdown=report,
        )
        run.sources = [ResearchRunSource(ordinal=index, **source) for index, source in enumerate(sources)]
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

    # ----------------------------------------------------------------- verify
    def verify(self, user: User, run_id: str) -> dict[str, Any]:
        run = self._owned(user, run_id)
        if run.kind != "quant_analysis":
            raise api_error(409, "unsupported_verification", "Only quant runs can be verified.")
        interval = str(run.inputs.get("interval"))
        range_ = str(run.inputs.get("range"))
        symbols = [str(item) for item in run.inputs.get("symbols") or []]

        try:
            datasets, sources, hashes = self._collect(symbols, interval, range_)
        except ProviderError as exc:
            run.verification_status = "unavailable"
            run.verified_at = datetime.now(UTC)
            run.verification_hash = None
            self.db.commit()
            return {
                "run": self.serialize(run),
                "verification": {
                    "status": "unavailable",
                    "checked_at": iso_utc(run.verified_at),
                    "detail": f"{exc.code}: {exc.message}",
                },
            }

        expected = {source.label: source.content_hash for source in run.sources}
        dataset_checks = [
            {
                "symbol": source["label"],
                "expected": expected.get(source["label"]),
                "actual": source["content_hash"],
                "match": expected.get(source["label"]) == source["content_hash"],
            }
            for source in sources
        ]
        dataset_ok = all(check["match"] for check in dataset_checks) and set(expected) == {
            check["symbol"] for check in dataset_checks
        }

        recomputed = compute_quant(datasets)
        recomputed_hash = result_hash(recomputed)
        if not dataset_ok:
            status = "dataset_drift"
            verification_hash = None
        elif recomputed_hash == run.result_hash:
            status = "verified"
            verification_hash = recomputed_hash
        else:
            status = "calculation_mismatch"
            verification_hash = recomputed_hash

        run.verification_status = status
        run.verified_at = datetime.now(UTC)
        run.verification_hash = verification_hash
        self.db.commit()
        self.db.refresh(run)

        return {
            "run": self.serialize(run),
            "verification": {
                "status": status,
                "checked_at": iso_utc(run.verified_at),
                "expected_result_hash": run.result_hash,
                "recomputed_result_hash": recomputed_hash,
                "dataset_checks": dataset_checks,
                "dataset_hashes": hashes,
            },
        }
