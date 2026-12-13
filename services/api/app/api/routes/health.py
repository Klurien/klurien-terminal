from __future__ import annotations

import time
from datetime import UTC, datetime

from fastapi import APIRouter

from app.cache import cache
from app.config import settings
from app.db import database_health
from app.providers.registry import registry
from app.services.provenance import iso_utc

router = APIRouter(tags=["health"])
_STARTED = time.monotonic()


@router.get("/health", summary="Service and dependency health")
@router.get("/api/v1/health", include_in_schema=False)
def health() -> dict:
    db = database_health()
    cache_health = cache.health()
    providers = registry.health()

    provider_ok = any(item["status"] in {"ok", "degraded"} for item in providers)
    healthy = db.get("status") == "ok" and cache_health.get("status") == "ok" and provider_ok

    return {
        "data": {
            "status": "ok" if healthy else "degraded",
            "service": {
                "name": settings.app_name,
                "version": settings.version,
                "env": settings.env,
                "uptime_s": round(time.monotonic() - _STARTED, 1),
            },
            "checks": {
                "database": db,
                "cache": cache_health,
                "providers": providers,
            },
            "time": iso_utc(datetime.now(UTC)),
        }
    }
