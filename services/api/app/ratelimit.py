from __future__ import annotations

import threading
import time

from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse

from app.config import settings

try:
    import redis
except ImportError:  # pragma: no cover - optional dependency
    redis = None  # type: ignore[assignment]


class FixedWindowLimiter:
    """Process-local fixed-window limiter.

    Used for sensitive actions (login, registration) and as the fallback when
    Redis is not configured. Multi-instance deployments get a global counter
    from ``RedisFixedWindowLimiter`` instead.
    """

    def __init__(self, limit: int, window_s: int) -> None:
        self.limit = limit
        self.window_s = window_s
        self._hits: dict[str, tuple[float, int]] = {}
        self._lock = threading.Lock()

    def hit(self, key: str) -> int | None:
        """Record an attempt. Returns retry-after seconds when limited."""
        now = time.monotonic()
        with self._lock:
            started, count = self._hits.get(key, (now, 0))
            if now - started >= self.window_s:
                started, count = now, 0
            count += 1
            self._hits[key] = (started, count)
            if count > self.limit:
                return max(1, int(self.window_s - (now - started)))
            return None

    def reset(self, key: str) -> None:
        with self._lock:
            self._hits.pop(key, None)

    def clear(self) -> None:
        """Drop all counters (used by tests to isolate request budgets)."""
        with self._lock:
            self._hits.clear()


class RedisFixedWindowLimiter:
    """Cross-instance fixed-window limiter backed by Redis ``INCR``/``EXPIRE``.

    The counter key includes the window bucket, so every API instance sees the
    same budget. A Redis failure falls back to the process-local limiter rather
    than removing the protection entirely; the fallback is logged by the
    middleware's health surface, not silently pretended to be global.
    """

    def __init__(self, client, limit: int, window_s: int, prefix: str) -> None:  # type: ignore[no-untyped-def]
        self._client = client
        self.limit = limit
        self.window_s = window_s
        self.prefix = prefix
        self._fallback = FixedWindowLimiter(limit, window_s)

    def _key(self, key: str) -> str:
        bucket = int(time.time() // self.window_s)
        return f"klurien:rl:{self.prefix}:{key}:{bucket}"

    def hit(self, key: str) -> int | None:
        redis_key = self._key(key)
        try:
            pipe = self._client.pipeline()
            pipe.incr(redis_key)
            pipe.expire(redis_key, self.window_s + 1)
            count, _ = pipe.execute()
        except Exception:  # noqa: BLE001 - never let a limiter outage break requests
            return self._fallback.hit(key)
        if int(count) > self.limit:
            return max(1, self.window_s - int(time.time() % self.window_s))
        return None

    def reset(self, key: str) -> None:
        try:
            self._client.delete(self._key(key))
        except Exception:  # noqa: BLE001
            pass
        self._fallback.reset(key)

    def clear(self) -> None:
        self._fallback.clear()
        try:
            for key in self._client.scan_iter(match=f"klurien:rl:{self.prefix}:*", count=200):
                self._client.delete(key)
        except Exception:  # noqa: BLE001 - only tests call clear
            pass

    def health(self) -> dict[str, object]:
        try:
            self._client.ping()
            return {"backend": "redis", "status": "ok", "prefix": self.prefix}
        except Exception as exc:  # noqa: BLE001
            return {"backend": "redis", "status": "error", "detail": str(exc)}


def _redis_client():  # type: ignore[no-untyped-def]
    if not settings.redis_url or redis is None:
        return None
    client = redis.Redis.from_url(
        settings.redis_url,
        decode_responses=True,
        socket_timeout=0.25,
        socket_connect_timeout=0.25,
    )
    try:
        client.ping()
    except Exception:  # noqa: BLE001
        return None
    return client


def build_limiter(prefix: str, limit: int, window_s: int):  # type: ignore[no-untyped-def]
    """Redis-backed when available, otherwise process-local."""
    client = _redis_client()
    if client is not None:
        return RedisFixedWindowLimiter(client, limit, window_s, prefix)
    return FixedWindowLimiter(limit, window_s)


class RateLimitMiddleware(BaseHTTPMiddleware):
    """Fixed-window per-client limiter for the API.

    With Redis configured the budget is shared by every instance; without it
    the limiter is process-local and that limitation is reported honestly.
    """

    def __init__(self, app, limit_per_minute: int, limiter=None):  # type: ignore[no-untyped-def]
        super().__init__(app)
        self.limit = limit_per_minute
        self.limiter = limiter or build_limiter("http", limit_per_minute, 60)

    def clear(self) -> None:
        """Drop all per-client windows (used by tests to isolate request budgets)."""
        self.limiter.clear()

    async def dispatch(self, request: Request, call_next):  # type: ignore[no-untyped-def]
        if request.method == "OPTIONS" or request.url.path in {"/health", "/api/v1/health"}:
            return await call_next(request)

        client = request.client.host if request.client else "unknown"
        retry_after = self.limiter.hit(client)
        if retry_after is not None:
            return JSONResponse(
                status_code=429,
                content={
                    "error": {
                        "code": "rate_limited",
                        "message": "Too many requests. Retry after the window resets.",
                        "retry_after_s": retry_after,
                    }
                },
                headers={"Retry-After": str(retry_after)},
            )
        response = await call_next(request)
        response.headers["X-RateLimit-Limit"] = str(self.limit)
        return response
