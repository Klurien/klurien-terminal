from __future__ import annotations

from copy import deepcopy
from datetime import datetime, timedelta

import pytest
from sqlalchemy import delete
from sqlalchemy.orm import Session

from app.db import SessionLocal
from app.models import CompanyFactSnapshot, CompanyFiling, CompanyProfile
from app.services import companies
from app.services.companies import normalize_ratios, normalize_statements
from tests.test_identity import register, unique_email

CIK = "0000320193"
SYMBOL = "AAPL"


def submissions_payload() -> dict:
    return {
        "cik": CIK,
        "name": "Fixture Apple Inc.",
        "tickers": ["AAPL"],
        "exchanges": ["Nasdaq"],
        "sic": "3571",
        "sicDescription": "Electronic Computers",
        "stateOfIncorporation": "CA",
        "fiscalYearEnd": "0925",
        "category": "Large accelerated filer",
        "entityType": "operating",
        "website": "https://example.invalid",
        "filings": {
            "recent": {
                "accessionNumber": ["0000320193-26-000001", "0000320193-26-000002"],
                "filingDate": ["2026-11-03", "2026-08-01"],
                "reportDate": ["2026-09-26", "2026-06-27"],
                "form": ["10-K", "10-Q"],
                "primaryDocument": ["aapl-20260926.htm", "aapl-20260627.htm"],
                "primaryDocDescription": ["10-K", "10-Q"],
            }
        },
    }


def facts_payload() -> dict:
    """Synthetic fixture with the real SEC XBRL shape (not real market data)."""
    return {
        "cik": 320193,
        "entityName": "Fixture Apple Inc.",
        "facts": {
            "us-gaap": {
                "RevenueFromContractWithCustomerExcludingAssessedTax": {
                    "units": {
                        "USD": [
                            {
                                "start": "2025-09-28",
                                "end": "2026-09-26",
                                "val": 1000,
                                "fy": 2026,
                                "fp": "FY",
                                "form": "10-K",
                                "filed": "2026-11-03",
                            },
                            {
                                "start": "2024-09-29",
                                "end": "2025-09-27",
                                "val": 900,
                                "fy": 2025,
                                "fp": "FY",
                                "form": "10-K",
                                "filed": "2025-11-01",
                            },
                            {
                                "start": "2026-03-29",
                                "end": "2026-06-27",
                                "val": 250,
                                "fy": 2026,
                                "fp": "Q3",
                                "form": "10-Q",
                                "filed": "2026-08-01",
                            },
                        ]
                    }
                },
                "NetIncomeLoss": {
                    "units": {
                        "USD": [
                            {
                                "start": "2025-09-28",
                                "end": "2026-09-26",
                                "val": 200,
                                "fy": 2026,
                                "fp": "FY",
                                "form": "10-K",
                                "filed": "2026-11-03",
                            },
                            {
                                # Restated value: the later filing must win.
                                "start": "2025-09-28",
                                "end": "2026-09-26",
                                "val": 210,
                                "fy": 2026,
                                "fp": "FY",
                                "form": "10-K",
                                "filed": "2026-12-01",
                            },
                            {
                                "start": "2024-09-29",
                                "end": "2025-09-27",
                                "val": 180,
                                "fy": 2025,
                                "fp": "FY",
                                "form": "10-K",
                                "filed": "2025-11-01",
                            },
                        ]
                    }
                },
                "EarningsPerShareDiluted": {
                    "units": {
                        "USD/shares": [
                            {
                                "start": "2025-09-28",
                                "end": "2026-09-26",
                                "val": 1.25,
                                "fy": 2026,
                                "fp": "FY",
                                "form": "10-K",
                                "filed": "2026-11-03",
                            }
                        ]
                    }
                },
            }
        },
    }


def ratio_facts_payload() -> dict:
    """Add the inputs needed by the ratio engine to the synthetic fixture."""
    payload = deepcopy(facts_payload())
    gaap = payload["facts"]["us-gaap"]

    def annual(value: float, end: str, filed: str, start: str | None) -> dict:
        row = {
            "end": end,
            "val": value,
            "fy": int(end[:4]),
            "fp": "FY",
            "form": "10-K",
            "filed": filed,
        }
        if start:
            row["start"] = start
        return row

    def add(
        concept: str,
        values: tuple[float, float],
        unit: str = "USD",
        duration: bool = False,
    ) -> None:
        starts = ("2025-09-28", "2024-09-29") if duration else (None, None)
        gaap[concept] = {
            "units": {
                unit: [
                    annual(values[0], "2026-09-26", "2026-11-03", starts[0]),
                    annual(values[1], "2025-09-27", "2025-11-01", starts[1]),
                ]
            }
        }

    add("GrossProfit", (450, 400), duration=True)
    add("OperatingIncomeLoss", (300, 250), duration=True)
    add("Assets", (5000, 4500))
    add("Liabilities", (2000, 1800))
    add("StockholdersEquity", (3000, 2700))
    add("NetCashProvidedByUsedInOperatingActivities", (260, 220), duration=True)
    add("PaymentsToAcquirePropertyPlantAndEquipment", (60, 50), duration=True)
    add("AssetsCurrent", (1200, 1100))
    add("LiabilitiesCurrent", (600, 550))
    add("InventoryNet", (200, 180))
    add("CashAndCashEquivalentsAtCarryingValue", (300, 280))
    add("PaymentsOfDividendsCommonStock", (50, 40), duration=True)
    gaap["EarningsPerShareDiluted"]["units"]["USD/shares"].append(
        annual(1.10, "2025-09-27", "2025-11-01", "2024-09-29")
    )
    return payload


class FakeSec:
    meta = companies.sec.meta

    def __init__(self) -> None:
        self.calls: list[str] = []

    def cik_for(self, symbol: str) -> str | None:
        return CIK if symbol.upper() == SYMBOL else None

    def submissions(self, cik: str) -> dict:
        self.calls.append(f"submissions:{cik}")
        return submissions_payload()

    def company_facts(self, cik: str) -> dict:
        self.calls.append(f"facts:{cik}")
        return facts_payload()


class RatioFakeSec(FakeSec):
    def company_facts(self, cik: str) -> dict:
        self.calls.append(f"facts:{cik}")
        return ratio_facts_payload()


MSFT_CIK = "0000789019"


class MultiSymbolFakeSec(RatioFakeSec):
    CIKS = {SYMBOL: CIK, "MSFT": MSFT_CIK}

    def cik_for(self, symbol: str) -> str | None:
        return self.CIKS.get(symbol.upper())

    def submissions(self, cik: str) -> dict:
        payload = submissions_payload()
        payload["cik"] = cik
        payload["name"] = f"Fixture filer {cik}"
        return payload


def shift_periods(payload: dict, days: int) -> dict:
    shifted = deepcopy(payload)
    gaap = shifted["facts"]["us-gaap"]
    for concept in gaap.values():
        for rows in concept["units"].values():
            for row in rows:
                for key in ("start", "end", "filed"):
                    value = row.get(key)
                    if not value:
                        continue
                    moment = datetime.strptime(str(value), "%Y-%m-%d") + timedelta(days=days)
                    row[key] = moment.strftime("%Y-%m-%d")
    return shifted


class DifferentFiscalYearFakeSec(MultiSymbolFakeSec):
    def company_facts(self, cik: str) -> dict:
        self.calls.append(f"facts:{cik}")
        payload = ratio_facts_payload()
        return shift_periods(payload, -90) if cik == MSFT_CIK else payload


class FiscalYearEndFakeSec(MultiSymbolFakeSec):
    """Same period end, different declared fiscal year end."""

    def submissions(self, cik: str) -> dict:
        payload = super().submissions(cik)
        if cik == MSFT_CIK:
            payload["fiscalYearEnd"] = "0630"
        return payload


@pytest.fixture(autouse=True)
def clean_company_tables():
    with SessionLocal() as db:
        db.execute(delete(CompanyFactSnapshot))
        db.execute(delete(CompanyFiling))
        db.execute(delete(CompanyProfile))
        db.commit()
    yield


@pytest.fixture()
def fake_sec(monkeypatch: pytest.MonkeyPatch) -> FakeSec:
    fake = FakeSec()
    monkeypatch.setattr(companies, "sec", fake)
    return fake


def test_normalize_statements_filters_forms_and_keeps_latest(db_session: Session) -> None:
    annual = normalize_statements(facts_payload(), period="annual", limit=6)
    revenue = annual["metrics"]["revenue"]
    assert revenue["concept"] == "RevenueFromContractWithCustomerExcludingAssessedTax"
    assert [row["period_end"] for row in revenue["rows"]] == ["2026-09-26", "2025-09-27"]
    # The later 10-K restatement wins for the same period.
    net_income = {row["period_end"]: row["value"] for row in annual["metrics"]["net_income"]["rows"]}
    assert net_income["2026-09-26"] == 210.0
    # Absent metrics are absent, never zero-filled.
    assert "gross_profit" not in annual["metrics"]
    table_row = next(row for row in annual["table"] if row["period_end"] == "2026-09-26")
    assert table_row["gross_profit"] is None
    assert table_row["eps_diluted"] == 1.25

    quarterly = normalize_statements(facts_payload(), period="quarterly", limit=6)
    assert [row["period_end"] for row in quarterly["metrics"]["revenue"]["rows"]] == ["2026-06-27"]
    assert "net_income" not in quarterly["metrics"]


def test_normalize_statements_prefers_the_most_recent_concept() -> None:
    payload = facts_payload()
    gaap = payload["facts"]["us-gaap"]
    gaap["PaymentsOfDividendsCommonStock"] = {
        "units": {
            "USD": [
                {
                    "start": "2023-10-01",
                    "end": "2024-09-28",
                    "val": 30,
                    "form": "10-K",
                    "filed": "2024-11-01",
                }
            ]
        }
    }
    gaap["PaymentsOfDividends"] = {
        "units": {
            "USD": [
                {
                    "start": "2025-09-28",
                    "end": "2026-09-26",
                    "val": 50,
                    "form": "10-K",
                    "filed": "2026-11-03",
                }
            ]
        }
    }

    normalized = normalize_statements(payload, period="annual", limit=6)
    dividends = normalized["metrics"]["dividends_paid"]
    # The first-listed concept is stale; the newer tag must win.
    assert dividends["concept"] == "PaymentsOfDividends"
    assert dividends["rows"][0]["value"] == 50.0


def test_normalize_statements_requires_matching_duration() -> None:
    payload = facts_payload()
    gaap = payload["facts"]["us-gaap"]
    revenue = gaap["RevenueFromContractWithCustomerExcludingAssessedTax"]["units"]["USD"]
    # A 10-K often contains a Q4 duration ending on the fiscal year end. It
    # must not be presented as the annual figure.
    revenue.append(
        {
            "start": "2026-06-28",
            "end": "2026-09-26",
            "val": 300,
            "form": "10-K",
            "filed": "2026-11-03",
        }
    )
    # A 10-Q can contain year-to-date cash-flow durations. They are not a
    # quarter and must not enter the quarterly view.
    cash = {
        "start": "2025-09-28",
        "end": "2026-06-27",
        "val": 900,
        "form": "10-Q",
        "filed": "2026-08-01",
    }
    gaap["NetCashProvidedByUsedInOperatingActivities"] = {"units": {"USD": [cash]}}

    annual = normalize_statements(payload, period="annual", limit=6)
    revenue_row = next(
        row for row in annual["metrics"]["revenue"]["rows"] if row["period_end"] == "2026-09-26"
    )
    assert revenue_row["value"] == 1000.0
    assert "operating_cash_flow" not in annual["metrics"]

    quarterly = normalize_statements(payload, period="quarterly", limit=6)
    assert "operating_cash_flow" not in quarterly["metrics"]


def test_normalize_ratios_is_same_period_and_traceable() -> None:
    normalized = normalize_statements(ratio_facts_payload(), period="annual", limit=6)
    engine = normalize_ratios(normalized)
    assert engine["version"] == "1.0.0"
    assert engine["coverage"]["available"] > 0

    latest = engine["periods"][0]
    assert latest["period_end"] == "2026-09-26"
    cells = latest["ratios"]
    assert cells["gross_margin"]["value"] == pytest.approx(0.45)
    assert cells["operating_margin"]["value"] == pytest.approx(0.30)
    assert cells["net_margin"]["value"] == pytest.approx(0.21)
    assert cells["free_cash_flow_margin"]["value"] == pytest.approx(0.20)
    assert cells["return_on_assets"]["value"] == pytest.approx(0.042)
    assert cells["return_on_equity"]["value"] == pytest.approx(0.07)
    assert cells["liabilities_to_equity"]["value"] == pytest.approx(2 / 3)
    assert cells["current_ratio"]["value"] == pytest.approx(2.0)
    assert cells["quick_ratio"]["value"] == pytest.approx(5 / 3)
    assert cells["asset_turnover"]["value"] == pytest.approx(0.2)
    assert cells["capex_intensity"]["value"] == pytest.approx(0.06)
    assert cells["dividend_payout"]["value"] == pytest.approx(50 / 210)
    assert cells["revenue_growth"]["value"] == pytest.approx(100 / 900)
    assert cells["net_income_growth"]["value"] == pytest.approx(30 / 180)
    assert cells["eps_growth"]["value"] == pytest.approx(0.15 / 1.10)

    gross_inputs = cells["gross_margin"]["inputs"]
    assert {item["metric"] for item in gross_inputs} == {"gross_profit", "revenue"}
    assert all(item["period_end"] == "2026-09-26" for item in gross_inputs)
    assert all(item["concept"] for item in gross_inputs)

    growth_inputs = cells["revenue_growth"]["inputs"]
    assert {item["relationship"] for item in growth_inputs} == {
        "current_period",
        "prior_period",
    }
    assert {item["period_end"] for item in growth_inputs} == {
        "2026-09-26",
        "2025-09-27",
    }

    oldest = engine["periods"][-1]["ratios"]["revenue_growth"]
    assert oldest["status"] == "missing_inputs"
    assert oldest["value"] is None
    assert "revenue:prior_period" in oldest["missing"]


def test_normalize_ratios_never_zero_fills_missing_inputs() -> None:
    payload = ratio_facts_payload()
    del payload["facts"]["us-gaap"]["InventoryNet"]
    normalized = normalize_statements(payload, period="annual", limit=6)
    cells = normalize_ratios(normalized)["periods"][0]["ratios"]

    assert cells["current_ratio"]["status"] == "ok"
    assert cells["current_ratio"]["value"] == pytest.approx(2.0)
    assert cells["quick_ratio"]["status"] == "missing_inputs"
    assert cells["quick_ratio"]["value"] is None
    assert cells["quick_ratio"]["missing"] == ["inventory"]
    assert {item["metric"] for item in cells["quick_ratio"]["inputs"]} == {
        "current_assets",
        "current_liabilities",
    }


def test_normalize_ratios_flags_negative_equity() -> None:
    payload = ratio_facts_payload()
    for row in payload["facts"]["us-gaap"]["StockholdersEquity"]["units"]["USD"]:
        if row["end"] == "2026-09-26":
            row["val"] = -100
    normalized = normalize_statements(payload, period="annual", limit=6)
    cells = normalize_ratios(normalized)["periods"][0]["ratios"]

    assert cells["return_on_equity"]["status"] == "not_meaningful"
    assert cells["return_on_equity"]["value"] is None
    assert cells["liabilities_to_equity"]["status"] == "not_meaningful"


def test_profile_is_cached_and_filings_are_stored(db_session: Session, fake_sec: FakeSec) -> None:
    service = companies.CompanyService(db_session)
    first = service.profile(SYMBOL)
    assert first["meta"]["cache"] == "miss"
    assert first["meta"]["provider"] == "sec_edgar"
    assert first["meta"]["license"]["redistribution"] == "public_record"
    assert first["data"]["profile"]["cik"] == CIK
    assert first["data"]["profile"]["sic_description"] == "Electronic Computers"
    assert fake_sec.calls == [f"submissions:{CIK}"]

    second = service.profile(SYMBOL)
    assert second["meta"]["cache"] == "db_hit"
    assert fake_sec.calls == [f"submissions:{CIK}"]

    filings = service.filings(SYMBOL, limit=10)
    assert len(filings["data"]["filings"]) == 2
    filing = filings["data"]["filings"][0]
    assert filing["form"] == "10-K"
    assert filing["filed_date"] == "2026-11-03"
    assert filing["url"].startswith("https://www.sec.gov/Archives/edgar/data/320193/")
    assert "000032019326000001" in filing["url"]


def test_statements_store_snapshot_and_reuse_it(db_session: Session, fake_sec: FakeSec) -> None:
    service = companies.CompanyService(db_session)
    first = service.statements(SYMBOL, period="annual", limit=4)
    assert first["meta"]["cache"] == "miss"
    assert first["meta"]["content_hash"].startswith("sha256:")
    assert first["data"]["table"][0]["revenue"] == 1000.0
    assert fake_sec.calls == [f"submissions:{CIK}", f"facts:{CIK}"]

    second = service.statements(SYMBOL, period="annual", limit=4)
    assert second["meta"]["cache"] == "db_hit"
    assert second["meta"]["content_hash"] == first["meta"]["content_hash"]
    assert fake_sec.calls == [f"submissions:{CIK}", f"facts:{CIK}"]


def test_statements_include_ratio_engine(client, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(companies, "sec", RatioFakeSec())
    response = client.get(f"/api/v1/companies/{SYMBOL}/statements?period=annual&limit=2")
    assert response.status_code == 200, response.text
    body = response.json()
    engine = body["data"]["ratio_engine"]
    assert engine["version"] == "1.0.0"
    assert engine["basis"] == "as_reported_xbrl_same_period"
    assert engine["periods"][0]["ratios"]["gross_margin"]["value"] == pytest.approx(0.45)
    assert engine["periods"][0]["ratios"]["gross_margin"]["inputs"][0]["concept"] == "GrossProfit"
    assert "derived_ratios_same_period" in body["meta"]["quality"]["checks"]
    assert "ratio_inputs_preserved" in body["meta"]["quality"]["checks"]


def test_comparison_status_is_explicit_about_mismatched_periods() -> None:
    same = companies.comparison_status(["2026-09-26", "2026-09-26"])
    assert same["status"] == "same_period"
    assert same["warning"] is None

    different = companies.comparison_status(["2026-09-26", "2026-06-30"])
    assert different["status"] == "different_periods"
    assert different["span_days"] == 88
    assert "not the same reporting period" in different["warning"]

    unknown = companies.comparison_status([])
    assert unknown["status"] == "unknown"
    assert unknown["warning"]


def test_normalize_statements_preserves_period_lengths_and_revisions() -> None:
    normalized = normalize_statements(facts_payload(), period="annual")
    revenue = normalized["metrics"]["revenue"]["rows"][0]
    assert revenue["period_start"] == "2025-09-28"
    assert revenue["period_days"] == 364
    net_income = normalized["metrics"]["net_income"]["rows"][0]
    assert net_income["revisions"] == 1
    assert net_income["filings"] == 2
    assert net_income["value"] == 210.0
    assert normalized["reporting_units"] == ["USD"]
    assert normalized["non_usd_units"] == []
    assert any("latest filed value" in note for note in normalized["notes"])


def test_normalize_statements_flags_non_usd_without_converting() -> None:
    payload = deepcopy(facts_payload())
    gaap = payload["facts"]["us-gaap"]
    rows = gaap["RevenueFromContractWithCustomerExcludingAssessedTax"]["units"].pop("USD")
    gaap["RevenueFromContractWithCustomerExcludingAssessedTax"]["units"]["EUR"] = rows

    normalized = normalize_statements(payload, period="annual")
    assert normalized["non_usd_units"] == ["EUR"]
    assert "revenue" not in normalized["metrics"]
    assert any("does not convert currencies" in note for note in normalized["notes"])
    assert all(row["revenue"] is None for row in normalized["table"])


def test_comparability_report_marks_calendar_currency_and_restatement_risks() -> None:
    report = companies.comparability_report(
        [
            {
                "symbol": "AAA",
                "latest_period": "2026-09-26",
                "fiscal_year_end": "0925",
                "latest_period_days": 364,
                "reporting_units": ["USD"],
                "metric_series": {
                    "net_income": {
                        "rows": [
                            {
                                "period_end": "2026-09-26",
                                "revisions": 1,
                                "filed": "2026-12-01",
                            }
                        ]
                    }
                },
            },
            {
                "symbol": "BBB",
                "latest_period": "2026-06-30",
                "fiscal_year_end": "0630",
                "latest_period_days": 305,
                "reporting_units": ["USD", "EUR"],
                "metric_series": {
                    "revenue": {
                        "rows": [
                            {
                                "period_end": "2026-06-30",
                                "revisions": 0,
                                "filed": "2026-08-01",
                            }
                        ]
                    }
                },
            },
        ],
        "annual",
    )
    assert report["status"] == "different_periods"
    assert report["fiscal_year_end_status"] == "different"
    assert report["period_length_status"] == "different"
    assert report["currency"]["status"] == "non_usd_reported"
    assert report["accounting_standard"] == "us-gaap"
    assert report["restatement_policy"] == "latest_filed_value_used"
    assert report["restatements"] == [
        {
            "symbol": "AAA",
            "metric": "net_income",
            "period_end": "2026-09-26",
            "revisions": 1,
            "latest_filed": "2026-12-01",
        }
    ]
    assert any("Fiscal year ends differ" in warning for warning in report["warnings"])
    assert any("Reporting-period lengths differ" in warning for warning in report["warnings"])
    assert any("does not convert currencies" in warning for warning in report["warnings"])
    assert any("changed value between filings" in warning for warning in report["warnings"])


def test_compare_two_companies(client, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(companies, "sec", MultiSymbolFakeSec())
    response = client.get("/api/v1/companies/compare?symbols=AAPL,MSFT&limit=3")
    assert response.status_code == 200, response.text
    body = response.json()
    data = body["data"]
    assert [item["symbol"] for item in data["companies"]] == ["AAPL", "MSFT"]
    assert data["errors"] == []
    comparability = data["comparability"]
    assert comparability["status"] == "same_period"
    assert comparability["period_basis"] == "annual"
    assert comparability["period_length_status"] == "same_within_10_days"
    assert comparability["currency"]["status"] == "usd"
    assert any(
        entry["symbol"] == "AAPL" and entry["metric"] == "net_income"
        for entry in comparability["restatements"]
    )
    for item in data["companies"]:
        assert item["latest_period"] == "2026-09-26"
        assert item["latest_period_days"] == 364
        assert item["reporting_units"] == ["USD"]
        assert item["metrics"]["revenue"] == 1000.0
        assert item["ratios"]["gross_margin"]["value"] == pytest.approx(0.45)
        assert item["ratios"]["gross_margin"]["inputs"][0]["concept"] == "GrossProfit"
        assert item["source"]["content_hash"].startswith("sha256:")
        assert item["source"]["provider"] == "sec_edgar"
    assert body["meta"]["dataset"] == "company.comparison"
    assert body["meta"]["is_live"] is False
    assert any("Coverage" in warning for warning in body["meta"]["warnings"])

    quarterly = client.get("/api/v1/companies/compare?symbols=AAPL,MSFT&period=quarterly")
    assert quarterly.status_code == 200, quarterly.text
    quarterly_compare = quarterly.json()["data"]["comparability"]
    assert quarterly_compare["period_basis"] == "quarterly"
    assert any("Q4" in warning for warning in quarterly_compare["warnings"])


def test_compare_flags_different_period_ends(client, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(companies, "sec", DifferentFiscalYearFakeSec())
    response = client.get("/api/v1/companies/compare?symbols=AAPL,MSFT")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["data"]["comparability"]["status"] == "different_periods"
    assert body["data"]["comparability"]["span_days"] == 90
    assert any("different period ends" in warning for warning in body["meta"]["warnings"])


def test_compare_flags_mismatched_fiscal_calendars(client, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(companies, "sec", FiscalYearEndFakeSec())
    response = client.get("/api/v1/companies/compare?symbols=AAPL,MSFT")
    assert response.status_code == 200, response.text
    body = response.json()
    comparability = body["data"]["comparability"]
    assert comparability["status"] == "same_period"
    assert comparability["fiscal_year_end_status"] == "different"
    assert comparability["fiscal_year_ends"] == {"AAPL": "0925", "MSFT": "0630"}
    assert any("Fiscal year ends differ" in warning for warning in body["meta"]["warnings"])


def test_compare_is_partial_when_one_symbol_fails(client, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(companies, "sec", MultiSymbolFakeSec())
    response = client.get("/api/v1/companies/compare?symbols=AAPL,NOTATICKER")
    assert response.status_code == 200, response.text
    body = response.json()
    assert len(body["data"]["companies"]) == 1
    assert body["data"]["errors"][0]["symbol"] == "NOTATICKER"
    assert body["data"]["errors"][0]["code"] == "company_not_found"
    assert body["meta"]["quality"]["status"] == "partial"
    assert any("Only one company loaded" in warning for warning in body["meta"]["warnings"])


@pytest.mark.parametrize("symbols", ["AAPL", "AAPL,MSFT,NVDA,SPY,QQQ,GC=F"])
def test_compare_requires_two_to_five_unique_symbols(
    client, monkeypatch: pytest.MonkeyPatch, symbols: str
) -> None:
    monkeypatch.setattr(companies, "sec", MultiSymbolFakeSec())
    response = client.get(f"/api/v1/companies/compare?symbols={symbols}")
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "invalid_comparison"


def test_screener_is_limited_to_the_stored_universe(client, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(companies, "sec", MultiSymbolFakeSec())
    assert client.get("/api/v1/companies/AAPL/statements").status_code == 200
    assert client.get("/api/v1/companies/MSFT/statements").status_code == 200

    response = client.get("/api/v1/companies/screener")
    assert response.status_code == 200, response.text
    body = response.json()
    universe = body["data"]["universe"]
    assert universe["company_count"] == 2
    assert universe["last_ingestion_at"]
    assert "Not SEC-wide" in universe["coverage_statement"]
    assert body["data"]["matched"] == 2
    assert body["data"]["returned"] == 2
    assert any("Not SEC-wide" in warning for warning in body["meta"]["warnings"])
    for row in body["data"]["rows"]:
        assert row["source"]["content_hash"].startswith("sha256:")
        assert row["source"]["provider"] == "sec_edgar"
        assert row["latest_period"] == "2026-09-26"
        assert row["ratios"]["net_margin"]["status"] == "ok"
        assert isinstance(row["missing"], list)

    profitable = client.get("/api/v1/companies/screener?min_net_margin=0.2")
    assert profitable.json()["data"]["matched"] == 2
    leveraged = client.get("/api/v1/companies/screener?max_liabilities_to_equity=0.5")
    assert leveraged.json()["data"]["matched"] == 0
    assert leveraged.json()["data"]["excluded"]["outside_filters"] == 2

    missing = client.get("/api/v1/companies/screener?min_revenue_growth=99")
    assert missing.json()["data"]["matched"] == 0

    invalid = client.get("/api/v1/companies/screener?sort=moon")
    assert invalid.status_code == 422


def test_company_research_report_is_immutable_and_owner_scoped(
    client, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(companies, "sec", MultiSymbolFakeSec())
    owner = unique_email("company-report")
    register(client, owner)
    response = client.post(
        "/api/v1/companies/research",
        json={"symbols": ["AAPL", "MSFT"], "period": "annual", "limit": 3},
    )
    assert response.status_code == 201, response.text
    body = response.json()
    run = body["data"]["run"]
    assert run["kind"] == "company_snapshot"
    assert run["engine"] == "company-intelligence"
    assert run["engine_version"] == "1.1.0"
    assert run["result_hash"].startswith("sha256:")
    assert len(run["sources"]) == 2
    assert {source["source_type"] for source in run["sources"]} == {"company.xbrl_snapshot"}
    assert all(source["bar_set_id"] is None for source in run["sources"])
    assert run["result"]["comparability"]["status"] == "same_period"
    assert run["result"]["comparability"]["restatement_policy"] == "latest_filed_value_used"
    assert run["assumptions"]["missing_values"] == "not_filled"
    assert body["meta"]["snapshot_pinned"] is False
    assert body["meta"]["reproducible"] is True

    fetched = client.get(f"/api/v1/research/runs/{run['id']}")
    assert fetched.status_code == 200
    assert fetched.json()["data"]["run"]["result_hash"] == run["result_hash"]

    verified = client.post(f"/api/v1/research/runs/{run['id']}/verify")
    assert verified.status_code == 200, verified.text
    verification = verified.json()["data"]["verification"]
    assert verification["status"] == "integrity_verified"
    assert verification["mode"] == "stored_result_integrity"
    assert verification["recomputed_result_hash"] == run["result_hash"]
    assert verification["integrity"]["missing_source_hashes"] == []
    assert len(verification["integrity"]["sources"]) == 2
    assert all(source["hash_recorded_in_dataset"] for source in verification["integrity"]["sources"])
    assert "does not assert provider accuracy" in verification["detail"]

    client.post("/api/v1/auth/logout")
    register(client, unique_email("company-intruder"))
    assert client.get(f"/api/v1/research/runs/{run['id']}").status_code == 404


def test_company_research_report_requires_auth(client) -> None:
    response = client.post("/api/v1/companies/research", json={"symbols": ["AAPL"], "period": "annual"})
    assert response.status_code == 401


def test_company_api_and_unknown_symbol(client, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(companies, "sec", FakeSec())

    profile = client.get(f"/api/v1/companies/{SYMBOL}")
    assert profile.status_code == 200, profile.text
    body = profile.json()
    assert body["data"]["profile"]["name"] == "Fixture Apple Inc."
    assert body["meta"]["provider"] == "sec_edgar"
    assert body["meta"]["is_live"] is False

    statements = client.get(f"/api/v1/companies/{SYMBOL}/statements?period=annual&limit=3")
    assert statements.status_code == 200
    assert statements.json()["data"]["metrics"]["revenue"]["concept"].startswith("Revenue")

    filings = client.get(f"/api/v1/companies/{SYMBOL}/filings?limit=1")
    assert filings.status_code == 200
    assert len(filings.json()["data"]["filings"]) == 1

    missing = client.get("/api/v1/companies/BTC-USD")
    assert missing.status_code == 404
    assert missing.json()["error"]["code"] == "company_not_found"
