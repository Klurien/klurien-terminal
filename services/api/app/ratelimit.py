from __future__ import annotations

import threading
import time
from collections import defaultdict, deque

from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse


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
