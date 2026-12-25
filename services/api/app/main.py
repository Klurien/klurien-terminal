from __future__ import annotations

import asyncio
import logging
import uuid
from contextlib import asynccontextmanager, suppress
from datetime import UTC, datetime

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import ORJSONResponse

from app.api.routes import (
    admin,
    alerts,
    api_keys,
    assistant,
    auth,
    companies,
    crypto,
    execution,
    health,
    instruments,
    internal,
    market,
    meta,
    news,
    onramp,
    research,
    wallets,
    watchlists,
    workspaces,
)
from app.config import settings
from app.db import SessionLocal, engine, init_database
from app.instruments_seed import seed_instruments
from app.logging import configure_logging, request_id_var
from app.providers.base import ProviderError
from app.providers.registry import registry
from app.ratelimit import RateLimitMiddleware
from app.services.alerts import alert_loop
from app.services.execution.reconciler import reconciliation_loop
from app.services.provenance import iso_utc

logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(_: FastAPI):
    configure_logging(settings.log_level)
    logger.info("Starting %s %s", settings.app_name, settings.version)
    if settings.auto_migrate:
        if init_database():
            try:
                with SessionLocal() as session:
                    seed_instruments(session)
            except Exception:  # noqa: BLE001
                logger.exception("Instrument seeding failed; API remains available")
    else:
        # Serverless: migrations and seeding are run by an operator against the
        # managed database; cold starts only connect.
        logger.info("Startup migrations disabled (AUTO_MIGRATE=false)")
    alert_task = asyncio.create_task(alert_loop()) if settings.alerts_enabled else None
    reconcile_task = (
        asyncio.create_task(reconciliation_loop()) if settings.execution_reconcile_enabled else None
    )
    try:
        yield
    finally:
        for task in (alert_task, reconcile_task):
            if task is not None:
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task
        registry.close_all()
        engine.dispose()
        logger.info("Shutdown complete")


app = FastAPI(
    title="Klurien Terminal API",
    version=settings.version,
    description=(
        "Market data and research API with mandatory provenance. "
        "No endpoint represents delayed data as live. Provider failures are returned explicitly."
    ),
    default_response_class=ORJSONResponse,
    lifespan=lifespan,
    docs_url="/docs",
    openapi_url="/openapi.json",
)

app.add_middleware(RateLimitMiddleware, limit_per_minute=settings.rate_limit_per_minute)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origin_list,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["*"],
    expose_headers=["X-Request-ID", "X-RateLimit-Limit"],
)


@app.middleware("http")
async def request_context(request: Request, call_next):  # type: ignore[no-untyped-def]
    request_id = request.headers.get("X-Request-ID") or uuid.uuid4().hex[:12]
    token = request_id_var.set(request_id)
    started = datetime.now(UTC)
    try:
        response = await call_next(request)
    finally:
        request_id_var.reset(token)
    duration_ms = round((datetime.now(UTC) - started).total_seconds() * 1000, 1)
    response.headers["X-Request-ID"] = request_id
    logger.info(
        "%s %s -> %s",
        request.method,
        request.url.path,
        response.status_code,
        extra={
            "method": request.method,
            "path": request.url.path,
            "status": response.status_code,
            "duration_ms": duration_ms,
        },
    )
    return response


@app.exception_handler(ProviderError)
async def provider_error_handler(_: Request, exc: ProviderError) -> ORJSONResponse:
    logger.warning(
        "Provider error: %s",
        exc.code,
        extra={"provider": exc.provider, "code": exc.code},
    )
    return ORJSONResponse(
        status_code=exc.status_code,
        content={
            "error": {
                "code": exc.code,
                "message": exc.message,
                "provider": exc.provider,
                "detail": exc.detail,
            },
            "request_id": request_id_var.get(),
        },
    )


@app.exception_handler(RequestValidationError)
async def validation_error_handler(_: Request, exc: RequestValidationError) -> ORJSONResponse:
    sensitive = {"password", "secret", "token", "api_key", "authorization"}
    fields = []
    for error in exc.errors():
        item = dict(error)
        location = " ".join(str(part).lower() for part in item.get("loc", ()))
        # Pydantic's error context can hold live exception objects (for example a
        # ValueError from a model validator) that JSON serializers cannot encode.
        ctx = item.get("ctx")
        if isinstance(ctx, dict):
            item["ctx"] = {
                key: value if isinstance(value, (str, int, float, bool, type(None))) else str(value)
                for key, value in ctx.items()
            }
        if any(word in location for word in sensitive):
            # Pydantic echoes the rejected value by default; never return a
            # password or token in a validation response.
            item.pop("input", None)
            item.pop("ctx", None)
        fields.append(item)
    return ORJSONResponse(
        status_code=422,
        content={
            "error": {
                "code": "validation_error",
                "message": "Request parameters failed validation.",
                "fields": fields,
            },
            "request_id": request_id_var.get(),
        },
    )


@app.exception_handler(HTTPException)
async def http_error_handler(_: Request, exc: HTTPException) -> ORJSONResponse:
    detail = exc.detail
    if isinstance(detail, dict) and "error" in detail:
        body = detail
    else:
        body = {"error": {"code": "http_error", "message": str(detail)}}
    return ORJSONResponse(status_code=exc.status_code, content=body)


@app.exception_handler(Exception)
async def unhandled_error_handler(_: Request, exc: Exception) -> ORJSONResponse:
    logger.exception("Unhandled error")
    return ORJSONResponse(
        status_code=500,
        content={
            "error": {
                "code": "internal_error",
                "message": "An unexpected error occurred. Use the request id when reporting it.",
            },
            "request_id": request_id_var.get(),
        },
    )


app.include_router(health.router)
app.include_router(auth.router, prefix=settings.api_prefix)
app.include_router(api_keys.router, prefix=settings.api_prefix)
app.include_router(assistant.router, prefix=settings.api_prefix)
app.include_router(admin.router, prefix=settings.api_prefix)
app.include_router(watchlists.router, prefix=settings.api_prefix)
app.include_router(workspaces.router, prefix=settings.api_prefix)
app.include_router(alerts.router, prefix=settings.api_prefix)
app.include_router(wallets.router, prefix=settings.api_prefix)
app.include_router(onramp.router, prefix=settings.api_prefix)
app.include_router(execution.router, prefix=settings.api_prefix)
app.include_router(internal.router, prefix=settings.api_prefix)
app.include_router(research.router, prefix=settings.api_prefix)
app.include_router(companies.router, prefix=settings.api_prefix)
app.include_router(instruments.router, prefix=settings.api_prefix)
app.include_router(crypto.router, prefix=settings.api_prefix)
app.include_router(news.router, prefix=settings.api_prefix)
app.include_router(market.router, prefix=settings.api_prefix)
app.include_router(meta.router, prefix=settings.api_prefix)


@app.get("/", include_in_schema=False)
def root() -> dict:
    return {
        "service": settings.app_name,
        "version": settings.version,
        "docs": "/docs",
        "health": "/health",
        "time": iso_utc(datetime.now(UTC)),
    }
