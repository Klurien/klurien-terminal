from __future__ import annotations

import pytest
from sqlalchemy import delete
from sqlalchemy.orm import Session

from app.db import SessionLocal
from app.models import CompanyFactSnapshot, CompanyFiling, CompanyProfile
from app.services import companies
from app.services.companies import normalize_statements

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
                                "end": "2026-09-26",
                                "val": 1000,
                                "fy": 2026,
                                "fp": "FY",
                                "form": "10-K",
                                "filed": "2026-11-03",
                            },
                            {
                                "end": "2025-09-27",
                                "val": 900,
                                "fy": 2025,
                                "fp": "FY",
                                "form": "10-K",
                                "filed": "2025-11-01",
                            },
                            {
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
                                "end": "2026-09-26",
                                "val": 200,
                                "fy": 2026,
                                "fp": "FY",
                                "form": "10-K",
                                "filed": "2026-11-03",
                            },
                            {
                                # Restated value: the later filing must win.
                                "end": "2026-09-26",
                                "val": 210,
                                "fy": 2026,
                                "fp": "FY",
                                "form": "10-K",
                                "filed": "2026-12-01",
                            },
                            {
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
