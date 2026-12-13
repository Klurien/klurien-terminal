from __future__ import annotations

from datetime import UTC, datetime

from fastapi import APIRouter

from app.cache import cache
from app.config import settings
from app.providers.registry import registry
from app.services.provenance import iso_utc

router = APIRouter(prefix="/meta", tags=["meta"])


@router.get("/providers", summary="Registered providers, licenses and current health")
def providers() -> dict:
    health = {item["provider"]: item for item in registry.health()}
    data = []
    for meta in registry.metas():
        data.append(
            {
                "id": meta.id,
                "name": meta.name,
                "datasets": list(meta.datasets),
                "homepage": meta.homepage,
                "delay_policy": meta.delay_policy,
                "license": {
                    "name": meta.license.name,
                    "redistribution": meta.license.redistribution,
                    "terms_url": meta.license.terms_url,
                    "attribution": meta.license.attribution,
                    "note": meta.license.note,
                },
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
        },
    }
