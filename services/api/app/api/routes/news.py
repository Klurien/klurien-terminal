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
from urllib.parse import urljoin, urlparse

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
_IMG_SRC_RE = re.compile(r"<img\b[^>]*?\bsrc\s*=\s*[\"']([^\"']+)[\"'][^>]*>", re.IGNORECASE | re.DOTALL)
_IMAGE_EXT_RE = re.compile(r"\.(?:avif|gif|jpe?g|png|webp)(?:$|[?#])", re.IGNORECASE)
_WIDTH_RE = re.compile(r"(?:^|;)\s*width\s*:\s*(\d+)", re.IGNORECASE)
_HEIGHT_RE = re.compile(r"(?:^|;)\s*height\s*:\s*(\d+)", re.IGNORECASE)


def _local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].lower()


def _clean_image_url(raw: str | None, base_url: str) -> str | None:
    if not raw:
        return None
    candidate = unescape(raw).strip().replace(" ", "%20")
    if not candidate:
        return None
    if candidate.startswith("//"):
        candidate = f"https:{candidate}"
    else:
        candidate = urljoin(base_url, candidate)
    parsed = urlparse(candidate)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return None
    if len(candidate) > 2048:
        return None
    return candidate


def _image_dimensions(attrs: dict[str, str], style: str = "") -> tuple[int | None, int | None]:
    width: int | None = None
    height: int | None = None
    for key in ("width", "data-width"):
        value = attrs.get(key)
        if value and value.isdigit():
            width = int(value)
            break
    for key in ("height", "data-height"):
        value = attrs.get(key)
        if value and value.isdigit():
            height = int(value)
            break
    if width is None:
        match = _WIDTH_RE.search(style)
        if match:
            width = int(match.group(1))
    if height is None:
        match = _HEIGHT_RE.search(style)
        if match:
            height = int(match.group(1))
    return width, height


def _image_candidate(
    raw_url: str | None,
    base_url: str,
    *,
    width: int | None = None,
    height: int | None = None,
) -> tuple[int, str] | None:
    url = _clean_image_url(raw_url, base_url)
    if not url:
        return None
    # Drop tracking pixels and broken 1×1 placeholders when the feed declares size.
    if (width is not None and width <= 2) or (height is not None and height <= 2):
        return None
    area = (width or 0) * (height or 0)
    return area, url


def _extract_image_url(item: ET.Element, link: str) -> str | None:
    """Return an image URL supplied by the feed item itself, or None.

    Publishers expose images differently: media:content, media:thumbnail,
    RSS enclosures or inline <img> tags in the description/content. We only
    read those fields and never crawl the article or synthesize artwork.
    """
    explicit: list[tuple[int, int, int, str]] = []
    index = 0

    def consider_media(element: ET.Element, tier: int) -> None:
        nonlocal index
        attrs = {key.lower(): value for key, value in element.attrib.items()}
        media_type = (attrs.get("type") or "").lower()
        medium = (attrs.get("medium") or "").lower()
        raw_url = attrs.get("url") or attrs.get("href")
        looks_like_image = (
            medium == "image"
            or media_type.startswith("image/")
            or bool(raw_url and _IMAGE_EXT_RE.search(raw_url))
        )
        if not looks_like_image:
            return
        width, height = _image_dimensions(attrs)
        candidate = _image_candidate(raw_url, link, width=width, height=height)
        if candidate:
            explicit.append((tier, -candidate[0], index, candidate[1]))
            index += 1

    for child in list(item):
        local = _local_name(child.tag)
        if local == "content":
            consider_media(child, 0)
        elif local == "enclosure":
            consider_media(child, 1)
        elif local == "thumbnail":
            consider_media(child, 2)
        elif local == "group":
            for nested in list(child):
                nested_local = _local_name(nested.tag)
                if nested_local == "content":
                    consider_media(nested, 0)
                elif nested_local == "thumbnail":
                    consider_media(nested, 2)

    if explicit:
        # Prefer explicit media/enclosure fields over thumbnails, then the
        # largest declared image. Ties keep the feed's original order.
        explicit.sort()
        return explicit[0][3]

    # Fall back to the first real <img> embedded in the feed item's own HTML.
    for child in list(item):
        if _local_name(child.tag) not in ("encoded", "description"):
            continue
        html = child.text or ""
        if "<img" not in html.lower():
            continue
        for match in _IMG_SRC_RE.finditer(html):
            tag_html = match.group(0)
            style_match = re.search(r'\bstyle\s*=\s*["\']([^"\']*)["\']', tag_html, re.IGNORECASE)
            attrs: dict[str, str] = {}
            for attr_match in re.finditer(
                r'\b(width|height|data-width|data-height)\s*=\s*["\'](\d+)["\']',
                tag_html,
                re.IGNORECASE,
            ):
                attrs[attr_match.group(1).lower()] = attr_match.group(2)
            width, height = _image_dimensions(attrs, style_match.group(1) if style_match else "")
            candidate = _image_candidate(match.group(1), link, width=width, height=height)
            if candidate:
                return candidate[1]
    return None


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
                "image_url": _extract_image_url(item, link),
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
                "Headlines and images link to the publisher. Summaries are trimmed plain text, not "
                "republished articles. Images are shown only when the publisher's feed supplies one."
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
