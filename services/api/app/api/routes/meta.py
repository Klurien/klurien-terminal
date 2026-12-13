from __future__ import annotations

from dataclasses import asdict
from datetime import UTC, datetime

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from app.cache import cache
from app.config import settings
from app.db import get_db
from app.providers.registry import registry
from app.services.freshness import provider_freshness
from app.services.provenance import iso_utc

router = APIRouter(prefix="/meta", tags=["meta"])


@router.get("/providers", summary="Registered providers, capabilities, licenses, freshness and health")
def providers(db: Session = Depends(get_db)) -> dict:
    health = {item["provider"]: item for item in registry.health()}
    freshness = provider_freshness(db)
    data = []
    for meta in registry.metas():
        data.append(
            {
                "id": meta.id,
                "name": meta.name,
                "datasets": list(meta.datasets),
                "homepage": meta.homepage,
                "delay_policy": meta.delay_policy,
                "capabilities": asdict(meta.capabilities),
                "license": {
                    "name": meta.license.name,
                    "redistribution": meta.license.redistribution,
                    "terms_url": meta.license.terms_url,
                    "attribution": meta.license.attribution,
                    "note": meta.license.note,
                },
                "freshness": freshness.get(
                    meta.id,
                    {
                        "status": "unknown",
                        "last_attempt_at": None,
                        "last_attempt_status": None,
                        "last_success_at": None,
                        "age_s": None,
                        "latency_ms": None,
                        "last_error_code": None,
                    },
                ),
                "health": health.get(meta.id),
            }
        )
    return {
        "data": {
            "providers": data,
            "configured": registry.names(),
            "not_configured": ["fred", "sec_edgar", "world_bank", "ecb", "gdelt"],
            "cache": cache.health(),
        },
        "meta": {
            "retrieved_at": iso_utc(datetime.now(UTC)),
            "env": settings.env,
            "version": settings.version,
            "freshness_stale_after_s": 900,
            "note": (
                "Capabilities describe implemented adapters only. Public endpoints are "
                "prototype/research sources unless their rights have been verified."
            ),
        },
    }
