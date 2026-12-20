"""Crypto news headlines from public RSS feeds.

No account, key or scraping bypass is involved: these are the publishers'
own public feeds. The route only links out to the original article and never
rewrites or republishes the body. Feeds are cached in memory for five minutes
so the terminal does not hammer the publishers.
"""

from __future__ import annotations

import re
import threading
import time
import xml.etree.ElementTree as ET
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from html import unescape

import httpx
from fastapi import APIRouter, Query

router = APIRouter(prefix="/news", tags=["news"])

FEEDS: tuple[dict[str, str], ...] = (
    {
        "id": "coindesk",
        "name": "CoinDesk",
        "url": "https://www.coindesk.com/arc/outboundfeeds/rss/",
        "homepage": "https://www.coindesk.com",
    },
    {
        "id": "cointelegraph",
        "name": "Cointelegraph",
        "url": "https://cointelegraph.com/rss",
        "homepage": "https://cointelegraph.com",
    },
    {
        "id": "decrypt",
        "name": "Decrypt",
        "url": "https://decrypt.co/feed",
        "homepage": "https://decrypt.co",
    },
    {
        "id": "theblock",
        "name": "The Block",
        "url": "https://www.theblock.co/rss.xml",
        "homepage": "https://www.theblock.co",
    },
    {
        "id": "bitcoinmagazine",
        "name": "Bitcoin Magazine",
        "url": "https://bitcoinmagazine.com/.rss/full/",
        "homepage": "https://bitcoinmagazine.com",
    },
)

CACHE_TTL_SECONDS = 300
MAX_ITEMS = 90
SUMMARY_LIMIT = 280

_lock = threading.Lock()
_cache: dict[str, object] = {"at": 0.0, "payload": None}

_TAG_RE = re.compile(r"<[^>]+>")
_SPACE_RE = re.compile(r"\s+")


def _clean_text(raw: str | None, limit: int = SUMMARY_LIMIT) -> str:
    if not raw:
        return ""
    text = unescape(_TAG_RE.sub(" ", raw))
    text = _SPACE_RE.sub(" ", text).strip()
    return text[:limit] + ("…" if len(text) > limit else "")


def _iso_datetime(raw: str | None) -> str | None:
    if not raw:
        return None
    try:
        parsed = parsedate_to_datetime(raw)
    except (TypeError, ValueError):
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed.astimezone(UTC).isoformat()


def _parse_feed(content: bytes, feed: dict[str, str]) -> list[dict]:
    root = ET.fromstring(content)
    channel = root.find("channel")
    items = channel.findall("item") if channel is not None else root.findall(".//item")
    output: list[dict] = []
    for item in items:
        title = _clean_text(item.findtext("title"), 180)
        link = (item.findtext("link") or "").strip()
        if not link:
            guid = item.find("guid")
            if guid is not None and (guid.get("isPermaLink") or "true").lower() != "false":
                link = (guid.text or "").strip()
        if not title or not link.startswith(("http://", "https://")):
            continue
        published = _iso_datetime(
            item.findtext("pubDate") or item.findtext("{http://purl.org/dc/elements/1.1/}date")
        )
        guid = item.findtext("guid") or link
        output.append(
            {
                "id": f"{feed['id']}:{guid}",
                "title": title,
                "url": link,
                "source": feed["name"],
                "source_id": feed["id"],
                "published_at": published,
                "summary": _clean_text(
                    item.findtext("description")
                    or item.findtext("{http://purl.org/rss/1.0/modules/content/}encoded")
                ),
            }
        )
    return output


def _fetch_news() -> dict:
    items: list[dict] = []
    feeds: list[dict] = []
    headers = {
        "User-Agent": "KlurienTerminal/0.1 (public RSS reader; +https://klurien-terminal.vercel.app)",
        "Accept": "application/rss+xml, application/xml, text/xml, */*",
    }
    with httpx.Client(timeout=10.0, follow_redirects=True, headers=headers) as client:
        for feed in FEEDS:
            try:
                response = client.get(feed["url"])
                response.raise_for_status()
                parsed = _parse_feed(response.content, feed)
            except Exception as error:  # noqa: BLE001 - per-feed isolation
                feeds.append(
                    {
                        "id": feed["id"],
                        "name": feed["name"],
                        "status": "error",
                        "detail": type(error).__name__,
                        "items": 0,
                    }
                )
                continue
            items.extend(parsed)
            feeds.append(
                {
                    "id": feed["id"],
                    "name": feed["name"],
                    "status": "ok",
                    "detail": None,
                    "items": len(parsed),
                }
            )

    seen: set[str] = set()
    unique: list[dict] = []
    for item in sorted(
        items,
        key=lambda entry: entry["published_at"] or "",
        reverse=True,
    ):
        if item["url"] in seen:
            continue
        seen.add(item["url"])
        unique.append(item)

    fetched_at = datetime.now(UTC).isoformat()
    return {
        "data": {
            "items": unique[:MAX_ITEMS],
            "feeds": feeds,
            "fetched_at": fetched_at,
        },
        "meta": {
            "provider": "rss",
            "source": "Publisher public RSS feeds",
            "count": len(unique[:MAX_ITEMS]),
            "feeds_ok": sum(1 for feed in feeds if feed["status"] == "ok"),
            "feeds_total": len(feeds),
            "cache": "memory",
            "cache_ttl_seconds": CACHE_TTL_SECONDS,
            "fetched_at": fetched_at,
            "note": (
                "Headlines link to the publisher. Summaries are trimmed plain text, not republished articles."
            ),
        },
    }


def cached_news() -> dict:
    """Whole cached news envelope, fetched at most once per TTL."""
    now = time.monotonic()
    with _lock:
        payload = _cache["payload"]
        age = now - float(_cache["at"])
        if isinstance(payload, dict) and age < CACHE_TTL_SECONDS:
            cached = payload
        else:
            fresh = _fetch_news()
            if fresh["data"]["items"]:
                _cache["at"] = now
                _cache["payload"] = fresh
                cached = fresh
            elif isinstance(payload, dict):
                # Keep the last good headlines visible when every feed is down.
                cached = payload
                cached["meta"] = {**cached["meta"], "stale": True}
            else:
                cached = fresh
    return cached


@router.get("", summary="Recent crypto headlines from public RSS feeds")
def news(limit: int = Query(default=40, ge=1, le=MAX_ITEMS)) -> dict:
    cached = cached_news()
    data = dict(cached["data"])
    data["items"] = data["items"][:limit]
    return {"data": data, "meta": cached["meta"]}
