from __future__ import annotations

import logging
from datetime import UTC, datetime

from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from app.models import Instrument

logger = logging.getLogger(__name__)

# Exchange-level reference metadata. Country is the listing venue's country;
# the timezone is the one used to interpret that venue's trading day. These are
# descriptive fields, not a claim that Klurien has licensed data for the venue.
EXCHANGE_METADATA: dict[str, tuple[str, str, str]] = {
    "NASDAQ": ("US", "America/New_York", "XNYS"),
    "NYSE": ("US", "America/New_York", "XNYS"),
    "NYSEARCA": ("US", "America/New_York", "XNYS"),
    "CBOE": ("US", "America/New_York", "XNYS"),
    "COMEX": ("US", "America/New_York", "XCME"),
    "NYMEX": ("US", "America/New_York", "XNYM"),
    "CBOT": ("US", "America/Chicago", "XCBT"),
    "ICE": ("US", "America/New_York", "IFUS"),
    "FX": ("GLOBAL", "America/New_York", "24/5"),
    "CCC": ("GLOBAL", "UTC", "24/7"),
    "LSE": ("GB", "Europe/London", "XLON"),
    "XETRA": ("DE", "Europe/Berlin", "XETR"),
    "JPX": ("JP", "Asia/Tokyo", "XTKS"),
    "HKEX": ("HK", "Asia/Hong_Kong", "XHKG"),
}

# Venue exceptions that a single exchange-level row cannot express.
SYMBOL_METADATA_OVERRIDES: dict[str, tuple[str, str, str]] = {
    "BZ=F": ("GB", "Europe/London", "IFEU"),  # ICE Futures Europe
    "DX-Y.NYB": ("US", "America/New_York", "IFUS"),  # ICE Futures U.S.
}

INSTRUMENT_TYPE_BY_ASSET_CLASS = {
    "equity": "EQUITY",
    "etf": "ETF",
    "index": "INDEX",
    "fx": "FX",
    "commodity": "FUTURE",
    "crypto": "CRYPTO",
    "fixed_income": "BOND_FUND",
    "derivative": "DERIVATIVE",
}
SYMBOL_INSTRUMENT_TYPE_OVERRIDES = {"^TNX": "YIELD_INDEX"}

PROTOTYPE_DATA_NOTE = (
    "Served from public unofficial endpoints for research/prototyping. "
    "Redistribution is prohibited and no SLA exists; a licensed feed is required for production."
)


def _metadata_for(symbol: str, exchange: str, asset_class: str) -> dict[str, str]:
    country, timezone, calendar = SYMBOL_METADATA_OVERRIDES.get(
        symbol, EXCHANGE_METADATA.get(exchange, ("GLOBAL", "UTC", "24/7"))
    )
    return {
        "country": country,
        "timezone": timezone,
        "trading_calendar": calendar,
        "instrument_type": SYMBOL_INSTRUMENT_TYPE_OVERRIDES.get(
            symbol, INSTRUMENT_TYPE_BY_ASSET_CLASS.get(asset_class, "INSTRUMENT")
        ),
        "data_status": "prototype_public",
        "data_status_note": PROTOTYPE_DATA_NOTE,
    }


# Curated launch catalog. Every row resolves to a real provider symbol; the
# provider remains the source of truth and missing data is reported, not filled.
# Fields: symbol, name, asset_class, exchange, currency, units, sort_order
INSTRUMENTS: list[tuple[str, str, str, str, str, str, int]] = [
    # Equities
    ("AAPL", "Apple Inc.", "equity", "NASDAQ", "USD", "price", 10),
    ("MSFT", "Microsoft Corporation", "equity", "NASDAQ", "USD", "price", 11),
    ("NVDA", "NVIDIA Corporation", "equity", "NASDAQ", "USD", "price", 12),
    ("AMZN", "Amazon.com, Inc.", "equity", "NASDAQ", "USD", "price", 13),
    ("GOOGL", "Alphabet Inc. Class A", "equity", "NASDAQ", "USD", "price", 14),
    ("META", "Meta Platforms, Inc.", "equity", "NASDAQ", "USD", "price", 15),
    ("TSLA", "Tesla, Inc.", "equity", "NASDAQ", "USD", "price", 16),
    ("BRK-B", "Berkshire Hathaway Inc. Class B", "equity", "NYSE", "USD", "price", 17),
    ("JPM", "JPMorgan Chase & Co.", "equity", "NYSE", "USD", "price", 18),
    ("XOM", "Exxon Mobil Corporation", "equity", "NYSE", "USD", "price", 19),
    ("LLY", "Eli Lilly and Company", "equity", "NYSE", "USD", "price", 20),
    ("V", "Visa Inc.", "equity", "NYSE", "USD", "price", 21),
    # ETFs
    ("SPY", "SPDR S&P 500 ETF Trust", "etf", "NYSEARCA", "USD", "price", 30),
    ("QQQ", "Invesco QQQ Trust", "etf", "NASDAQ", "USD", "price", 31),
    ("IWM", "iShares Russell 2000 ETF", "etf", "NYSEARCA", "USD", "price", 32),
    ("DIA", "SPDR Dow Jones Industrial Average ETF", "etf", "NYSEARCA", "USD", "price", 33),
    ("GLD", "SPDR Gold Shares", "etf", "NYSEARCA", "USD", "price", 34),
    ("SLV", "iShares Silver Trust", "etf", "NYSEARCA", "USD", "price", 35),
    ("EEM", "iShares MSCI Emerging Markets ETF", "etf", "NYSEARCA", "USD", "price", 36),
    ("XLE", "Energy Select Sector SPDR Fund", "etf", "NYSEARCA", "USD", "price", 37),
    ("XLF", "Financial Select Sector SPDR Fund", "etf", "NYSEARCA", "USD", "price", 38),
    ("SMH", "VanEck Semiconductor ETF", "etf", "NASDAQ", "USD", "price", 39),
    # Fixed income
    ("TLT", "iShares 20+ Year Treasury Bond ETF", "fixed_income", "NASDAQ", "USD", "price", 40),
    ("IEF", "iShares 7-10 Year Treasury Bond ETF", "fixed_income", "NASDAQ", "USD", "price", 41),
    ("SHY", "iShares 1-3 Year Treasury Bond ETF", "fixed_income", "NASDAQ", "USD", "price", 42),
    (
        "LQD",
        "iShares iBoxx $ Investment Grade Corporate Bond ETF",
        "fixed_income",
        "NYSEARCA",
        "USD",
        "price",
        43,
    ),
    ("HYG", "iShares iBoxx $ High Yield Corporate Bond ETF", "fixed_income", "NYSEARCA", "USD", "price", 44),
    ("^TNX", "CBOE 10-Year Treasury Note Yield Index", "fixed_income", "CBOE", "USD", "percent", 45),
    # Indices
    ("^GSPC", "S&P 500", "index", "CBOE", "USD", "index_points", 50),
    ("^IXIC", "Nasdaq Composite", "index", "NASDAQ", "USD", "index_points", 51),
    ("^NDX", "Nasdaq 100", "index", "NASDAQ", "USD", "index_points", 52),
    ("^DJI", "Dow Jones Industrial Average", "index", "NYSE", "USD", "index_points", 52),
    ("^RUT", "Russell 2000", "index", "CBOE", "USD", "index_points", 53),
    ("^VIX", "CBOE Volatility Index", "index", "CBOE", "USD", "index_points", 54),
    ("^FTSE", "FTSE 100", "index", "LSE", "GBP", "index_points", 55),
    ("^GDAXI", "DAX", "index", "XETRA", "EUR", "index_points", 56),
    ("^N225", "Nikkei 225", "index", "JPX", "JPY", "index_points", 57),
    ("^HSI", "Hang Seng Index", "index", "HKEX", "HKD", "index_points", 58),
    ("DX-Y.NYB", "US Dollar Index", "index", "ICE", "USD", "index_points", 59),
    # Foreign exchange
    ("EURUSD=X", "EUR/USD", "fx", "FX", "USD", "exchange_rate", 70),
    ("GBPUSD=X", "GBP/USD", "fx", "FX", "USD", "exchange_rate", 71),
    ("USDJPY=X", "USD/JPY", "fx", "FX", "JPY", "exchange_rate", 72),
    ("USDCHF=X", "USD/CHF", "fx", "FX", "CHF", "exchange_rate", 73),
    ("AUDUSD=X", "AUD/USD", "fx", "FX", "USD", "exchange_rate", 74),
    ("USDCAD=X", "USD/CAD", "fx", "FX", "CAD", "exchange_rate", 75),
    ("USDCNY=X", "USD/CNY", "fx", "FX", "CNY", "exchange_rate", 76),
    # Commodities
    ("GC=F", "Gold Futures", "commodity", "COMEX", "USD", "price", 80),
    ("SI=F", "Silver Futures", "commodity", "COMEX", "USD", "price", 81),
    ("CL=F", "WTI Crude Oil Futures", "commodity", "NYMEX", "USD", "price", 82),
    ("BZ=F", "Brent Crude Oil Futures", "commodity", "ICE", "USD", "price", 83),
    ("NG=F", "Natural Gas Futures", "commodity", "NYMEX", "USD", "price", 84),
    ("HG=F", "Copper Futures", "commodity", "COMEX", "USD", "price", 85),
    ("ZC=F", "Corn Futures", "commodity", "CBOT", "USD", "price", 86),
    ("ZW=F", "Wheat Futures", "commodity", "CBOT", "USD", "price", 87),
    # Crypto
    ("BTC-USD", "Bitcoin", "crypto", "CCC", "USD", "price", 90),
    ("ETH-USD", "Ethereum", "crypto", "CCC", "USD", "price", 91),
    ("SOL-USD", "Solana", "crypto", "CCC", "USD", "price", 92),
    ("XRP-USD", "XRP", "crypto", "CCC", "USD", "price", 93),
    ("ADA-USD", "Cardano", "crypto", "CCC", "USD", "price", 94),
]


def seed_instruments(session: Session) -> int:
    rows = [
        {
            "symbol": symbol,
            "name": name,
            "asset_class": asset_class,
            "exchange": exchange,
            "currency": currency,
            "units": units,
            "provider": "multi",
            "provider_symbol": symbol,
            "active": True,
            "sort_order": sort_order,
            "updated_at": datetime.now(UTC),
            **_metadata_for(symbol, exchange, asset_class),
        }
        for symbol, name, asset_class, exchange, currency, units, sort_order in INSTRUMENTS
    ]
    statement = insert(Instrument).values(rows)
    statement = statement.on_conflict_do_update(
        index_elements=[Instrument.symbol],
        set_={
            "name": statement.excluded.name,
            "asset_class": statement.excluded.asset_class,
            "exchange": statement.excluded.exchange,
            "currency": statement.excluded.currency,
            "units": statement.excluded.units,
            "provider": statement.excluded.provider,
            "provider_symbol": statement.excluded.provider_symbol,
            "active": statement.excluded.active,
            "sort_order": statement.excluded.sort_order,
            "country": statement.excluded.country,
            "timezone": statement.excluded.timezone,
            "trading_calendar": statement.excluded.trading_calendar,
            "instrument_type": statement.excluded.instrument_type,
            "data_status": statement.excluded.data_status,
            "data_status_note": statement.excluded.data_status_note,
            "updated_at": statement.excluded.updated_at,
        },
    )
    session.execute(statement)
    session.commit()
    logger.info("Instrument catalog seeded (%d rows)", len(rows))
    return len(rows)
