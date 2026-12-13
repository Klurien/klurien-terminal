from __future__ import annotations

import time
from datetime import UTC, datetime

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from app.cache import cache
from app.config import settings
from app.db import database_health, get_db
from app.providers.registry import registry
from app.services.freshness import provider_freshness
from app.services.provenance import iso_utc

router = APIRouter(tags=["health"])
_STARTED = time.monotonic()


@router.get("/health", summary="Service and dependency health")
@router.get("/api/v1/health", include_in_schema=False)
def health(db_session: Session = Depends(get_db)) -> dict:
    db = database_health()
    cache_health = cache.health()
    providers = registry.health()
    freshness = provider_freshness(db_session)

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
                "data_freshness": freshness,
            },
            "time": iso_utc(datetime.now(UTC)),
        }
    }
