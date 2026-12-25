from __future__ import annotations

from functools import lru_cache

from pydantic import AliasChoices, Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Runtime configuration. Everything has a safe local-development default."""

    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    app_name: str = "Klurien Terminal API"
    version: str = "0.1.0"
    # KLURIEN_ENV is the documented name; ENV remains accepted for compatibility.
    env: str = Field(default="development", validation_alias=AliasChoices("KLURIEN_ENV", "ENV"))
    log_level: str = "INFO"

    api_prefix: str = "/api/v1"
    database_url: str = "postgresql+psycopg:///klurien"
    # Serverless deployments disable startup migrations and run them from an
    # operator machine against the managed database instead.
    auto_migrate: bool = True
    db_pool_size: int = 5
    db_max_overflow: int = 5
    redis_url: str | None = None
    cors_origins: str = "http://localhost:3000,http://127.0.0.1:3000"

    rate_limit_per_minute: int = 180
    quote_cache_ttl_s: int = 45

    # Provider resilience. State is process-local and only guards upstreams.
    provider_failure_threshold: int = 3
    provider_circuit_cooldown_s: int = 60
    provider_retry_attempts: int = 2
    provider_retry_backoff_s: float = 0.25

    # Identity. Sessions are httpOnly cookies; only their SHA-256 hash is stored.
    session_cookie_name: str = "klurien_session"
    # Non-httpOnly companion cookie read by the web client and echoed back in
    # the X-CSRF-Token header on state-changing session requests.
    csrf_cookie_name: str = "klurien_csrf"
    session_ttl_hours: int = 168
    allow_open_registration: bool = True
    auth_attempt_limit: int = 10
    auth_attempt_window_s: int = 300

    # Server-side alert evaluation (advisory-locked, single process in M2).
    alerts_enabled: bool = True
    alert_eval_interval_s: int = 30
    # Bearer secret for scheduler-only routes (POST /internal/alerts/evaluate).
    # Unset means the route refuses to run.
    cron_secret: str | None = None

    # Non-custodial execution workflow. Testnet is enabled by default.
    # Real-money/mainnet execution requires an explicit per-user owner
    # authorization recorded in the database (see guard.py); no environment
    # setting can grant it. execution_mainnet_enabled is a disable-only kill
    # switch for an authorized deployment.
    execution_testnet_enabled: bool = True
    execution_mainnet_enabled: bool = True
    execution_hyperliquid_testnet_url: str = "https://api.hyperliquid-testnet.xyz"
    execution_hyperliquid_mainnet_url: str = "https://api.hyperliquid.xyz"
    execution_http_timeout_s: float = 10.0
    execution_intent_ttl_s: int = 300
    execution_testnet_max_notional_usd: float = 10_000.0
    execution_mainnet_max_notional_usd: float = 1_000.0
    execution_max_slippage_bps: float = 100.0
    execution_max_intents_per_minute: int = 20
    # Persistent reconciliation: safe under an advisory lock from a scheduler
    # or several serverless instances. The in-process loop is opt-in.
    execution_reconcile_enabled: bool = False
    execution_reconcile_interval_s: int = 60
    execution_reconcile_min_age_s: int = 60
    execution_reconcile_batch_size: int = 25
    execution_unknown_alert_after_s: int = 300
    wallet_challenge_ttl_s: int = 600

    # Fiat-to-crypto on-ramp (Coinbase Onramp hosted checkout). Disabled until
    # a CDP Secret API Key is configured; the server never sees card details,
    # keys or funds and only creates single-use checkout URLs. The buyer must
    # be signed in to start a purchase.
    onramp_enabled: bool = True
    cdp_api_key_id: str | None = None
    cdp_api_key_secret: str | None = None
    coinbase_onramp_api_base: str = "https://api.cdp.coinbase.com/platform"
    coinbase_onramp_redirect_url: str | None = None
    coinbase_onramp_timeout_s: float = 10.0
    onramp_sessions_per_minute: int = 10

    # Optional AI assistant. Any OpenAI-compatible chat endpoint works: the
    # hosted DeepSeek API by default, or a self-hosted server (Ollama, vLLM,
    # llama.cpp, LM Studio). Unset means the assistant route fails closed with
    # a clear not_configured response; no other feature depends on it. The
    # legacy DEEPSEEK_* names are still accepted as aliases.
    assistant_api_key: str | None = Field(
        default=None,
        validation_alias=AliasChoices("ASSISTANT_API_KEY", "DEEPSEEK_API_KEY"),
    )
    assistant_base_url: str = Field(
        default="https://api.deepseek.com",
        validation_alias=AliasChoices("ASSISTANT_BASE_URL", "DEEPSEEK_BASE_URL"),
    )
    assistant_model: str = Field(
        default="deepseek-chat",
        validation_alias=AliasChoices("ASSISTANT_MODEL", "DEEPSEEK_MODEL"),
    )
    assistant_timeout_s: float = 45.0

    # Optional providers are reported as not_configured when these are absent.
    fred_api_key: str | None = None
    sec_user_agent: str = "Klurien Terminal research contact@example.com"

    http_timeout_s: float = 15.0

    @field_validator("database_url")
    @classmethod
    def _normalize_database_url(cls, value: str) -> str:
        """Accept the URL forms managed Postgres providers hand out."""
        if value.startswith("postgres://"):
            return "postgresql+psycopg://" + value.removeprefix("postgres://")
        if value.startswith("postgresql://"):
            return "postgresql+psycopg://" + value.removeprefix("postgresql://")
        return value

    @property
    def cors_origin_list(self) -> list[str]:
        return [origin.strip() for origin in self.cors_origins.split(",") if origin.strip()]


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()


settings = get_settings()
