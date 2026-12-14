"""Per-provider circuit breaking and bounded retries.

The terminal must keep working when one upstream provider throttles or times
out, and it must stop hammering a provider that is already failing. State is
process-local on purpose: it is an operational guard, not a source of truth.
The shared bar store remains the durable cache.
"""

from __future__ import annotations

import logging
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from app.config import settings
from app.providers.base import ProviderError

logger = logging.getLogger(__name__)

# Only transient failures are retried. A rate limit, an unsupported interval
# or a bad symbol will not improve by asking again immediately.
RETRYABLE_CODES = {
    "timeout",
    "connection_error",
    "network_error",
    "provider_error",
    "upstream_error",
}


@dataclass
class CircuitRecord:
    failures: int = 0
    opened_at: datetime | None = None
    last_error: str | None = None
    last_failure_at: datetime | None = None
    successes: int = 0
    opens: int = 0

    def to_dict(self) -> dict[str, Any]:
        return {
            "failures": self.failures,
            "opened_at": self.opened_at.isoformat() if self.opened_at else None,
            "last_error": self.last_error,
            "last_failure_at": self.last_failure_at.isoformat() if self.last_failure_at else None,
            "successes": self.successes,
            "opens": self.opens,
        }


@dataclass
class CircuitDecision:
    allowed: bool
    reason: str | None = None
    retry_after_s: int | None = None


class ProviderCircuitBreaker:
    def __init__(
        self,
        failure_threshold: int | None = None,
        cooldown_s: int | None = None,
    ) -> None:
        self.failure_threshold = failure_threshold or settings.provider_failure_threshold
        self.cooldown_s = cooldown_s or settings.provider_circuit_cooldown_s
        self._records: dict[str, CircuitRecord] = {}
        self._lock = threading.Lock()

    def allow(self, provider: str) -> CircuitDecision:
        with self._lock:
            record = self._records.get(provider)
            if record is None or record.opened_at is None:
                return CircuitDecision(allowed=True)
            elapsed = (datetime.now(UTC) - record.opened_at).total_seconds()
            if elapsed >= self.cooldown_s:
                # Half-open: let one request through to probe recovery.
                return CircuitDecision(allowed=True, reason="half_open")
            retry_after = max(1, int(self.cooldown_s - elapsed))
            return CircuitDecision(
                allowed=False,
                reason=f"circuit open after {record.failures} failures: {record.last_error or 'unknown'}",
                retry_after_s=retry_after,
            )

    def record_success(self, provider: str) -> None:
        with self._lock:
            record = self._records.setdefault(provider, CircuitRecord())
            if record.opened_at is not None:
                logger.info("Provider circuit closed for %s after a successful probe", provider)
            record.failures = 0
            record.opened_at = None
            record.successes += 1

    def record_failure(self, provider: str, error: str) -> None:
        with self._lock:
            record = self._records.setdefault(provider, CircuitRecord())
            record.failures += 1
            record.last_error = error
            record.last_failure_at = datetime.now(UTC)
            if record.failures >= self.failure_threshold and record.opened_at is None:
                record.opened_at = datetime.now(UTC)
                record.opens += 1
                logger.warning(
                    "Provider circuit opened for %s after %s failures: %s",
                    provider,
                    record.failures,
                    error,
                )

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            return {provider: record.to_dict() for provider, record in self._records.items()}

    def reset(self) -> None:
        with self._lock:
            self._records.clear()


provider_circuit = ProviderCircuitBreaker()


def call_with_retry[T](
    provider: str,
    operation: Callable[[], T],
    *,
    attempts: int | None = None,
    backoff_s: float | None = None,
) -> T:
    """Run an operation with bounded retries on transient provider failures."""
    total = max(1, attempts or settings.provider_retry_attempts)
    delay = backoff_s if backoff_s is not None else settings.provider_retry_backoff_s
    for attempt in range(1, total + 1):
        try:
            return operation()
        except ProviderError as exc:
            retryable = exc.code in RETRYABLE_CODES
            if not retryable or attempt == total:
                raise
            logger.warning(
                "Retrying %s after %s (attempt %s/%s)",
                provider,
                exc.code,
                attempt,
                total,
            )
            time.sleep(delay * (2 ** (attempt - 1)))
    raise AssertionError("unreachable")


def open_circuit_detail(provider: str, decision: CircuitDecision) -> str:
    retry = f" Retry in about {decision.retry_after_s}s." if decision.retry_after_s is not None else ""
    return f"{provider}: {decision.reason or 'temporarily unavailable'}.{retry}"


def cooldown_deadline(provider: str) -> str | None:
    """Human-readable moment when an open circuit may be probed again."""
    record = provider_circuit.snapshot().get(provider)
    opened = record.get("opened_at") if record else None
    if not opened:
        return None
    opened_at = datetime.fromisoformat(opened)
    return (opened_at + timedelta(seconds=provider_circuit.cooldown_s)).isoformat()
