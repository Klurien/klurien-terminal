from __future__ import annotations

import threading
import time
from collections import defaultdict, deque

from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse


class FixedWindowLimiter:
    """Small in-process limiter for sensitive actions (login, registration).

    Like the request middleware, this is per-process. Multi-instance
    deployments must move the counter to Redis; the limitation is documented.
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


class RateLimitMiddleware(BaseHTTPMiddleware):
    """Fixed-window per-client limiter for a single API process.

    Multi-instance deployments must move this counter to Redis; that limitation
    is documented rather than pretending the limit is global.
    """

    def __init__(self, app, limit_per_minute: int) -> None:  # type: ignore[no-untyped-def]
        super().__init__(app)
        self.limit = limit_per_minute
        self._hits: dict[str, deque[float]] = defaultdict(deque)
        self._lock = threading.Lock()

    def clear(self) -> None:
        """Drop all per-client windows (used by tests to isolate request budgets)."""
        with self._lock:
            self._hits.clear()

    async def dispatch(self, request: Request, call_next):  # type: ignore[no-untyped-def]
        if request.method == "OPTIONS" or request.url.path in {"/health", "/api/v1/health"}:
            return await call_next(request)

        client = request.client.host if request.client else "unknown"
        now = time.monotonic()
        with self._lock:
            hits = self._hits[client]
            while hits and hits[0] < now - 60:
                hits.popleft()
            if len(hits) >= self.limit:
                retry_after = max(1, int(60 - (now - hits[0])))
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
            hits.append(now)
        response = await call_next(request)
        response.headers["X-RateLimit-Limit"] = str(self.limit)
        return response
