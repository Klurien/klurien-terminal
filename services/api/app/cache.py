from __future__ import annotations

import threading
import time
from collections import OrderedDict
from typing import Any

from app.config import settings

try:
    import redis
except ImportError:  # pragma: no cover - optional dependency
    redis = None  # type: ignore[assignment]


class TtlCache:
    """Small process-local TTL cache. Used when Redis is not configured."""

    def __init__(self, max_entries: int = 2048) -> None:
        self._data: OrderedDict[str, tuple[float, Any]] = OrderedDict()
        self._lock = threading.Lock()
        self._max = max_entries

    def get(self, key: str) -> Any | None:
        with self._lock:
            item = self._data.get(key)
            if item is None:
                return None
            expires, value = item
            if expires < time.monotonic():
                self._data.pop(key, None)
                return None
            self._data.move_to_end(key)
            return value

    def set(self, key: str, value: Any, ttl_s: int) -> None:
        with self._lock:
            self._data[key] = (time.monotonic() + ttl_s, value)
            self._data.move_to_end(key)
            while len(self._data) > self._max:
                self._data.popitem(last=False)

    def health(self) -> dict[str, object]:
        return {"backend": "memory", "status": "ok", "entries": len(self._data)}


class RedisCache:
    def __init__(self, url: str) -> None:
        assert redis is not None
        self._client = redis.Redis.from_url(url, decode_responses=True, socket_timeout=2)

    def get(self, key: str) -> Any | None:
        import json

        value = self._client.get(key)
        return json.loads(value) if value else None

    def set(self, key: str, value: Any, ttl_s: int) -> None:
        import json

        self._client.setex(key, ttl_s, json.dumps(value, default=str))

    def health(self) -> dict[str, object]:
        started = time.perf_counter()
        try:
            self._client.ping()
            return {
                "backend": "redis",
                "status": "ok",
                "latency_ms": round((time.perf_counter() - started) * 1000, 1),
            }
        except Exception as exc:  # noqa: BLE001
            return {"backend": "redis", "status": "error", "detail": str(exc)}


def build_cache() -> TtlCache | RedisCache:
    if settings.redis_url and redis is not None:
        cache = RedisCache(settings.redis_url)
        if cache.health().get("status") == "ok":
            return cache
    return TtlCache()


cache = build_cache()
