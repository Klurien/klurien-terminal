"""Distributed rate limiter: shared budget and failure fallback."""

from __future__ import annotations

import pytest

from app.ratelimit import RedisFixedWindowLimiter


class FakePipeline:
    def __init__(self, store: dict[str, int]) -> None:
        self.store = store
        self.ops: list[tuple[str, str, int | None]] = []

    def incr(self, key: str) -> FakePipeline:
        self.ops.append(("incr", key, None))
        return self

    def expire(self, key: str, ttl: int) -> FakePipeline:
        self.ops.append(("expire", key, ttl))
        return self

    def execute(self) -> list[object]:
        results: list[object] = []
        for op, key, _ttl in self.ops:
            if op == "incr":
                self.store[key] = self.store.get(key, 0) + 1
                results.append(self.store[key])
            else:
                results.append(True)
        self.ops = []
        return results


class FakeRedis:
    def __init__(self) -> None:
        self.store: dict[str, int] = {}

    def pipeline(self) -> FakePipeline:
        return FakePipeline(self.store)

    def delete(self, key: str) -> None:
        self.store.pop(key, None)

    def scan_iter(self, match: str | None = None, count: int | None = None):  # noqa: ANN201
        yield from list(self.store)

    def ping(self) -> bool:
        return True


class BrokenRedis:
    def pipeline(self) -> FakePipeline:
        raise RuntimeError("redis unavailable")


def test_redis_limiter_shares_one_window_across_instances(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("app.ratelimit.time.time", lambda: 1_000_000.0)
    client = FakeRedis()
    instance_a = RedisFixedWindowLimiter(client, limit=2, window_s=60, prefix="audit")
    instance_b = RedisFixedWindowLimiter(client, limit=2, window_s=60, prefix="audit")

    assert instance_a.hit("203.0.113.7") is None
    assert instance_b.hit("203.0.113.7") is None
    # Third request across a *different* instance is still limited.
    assert instance_a.hit("203.0.113.7") is not None
    # Another client key has its own budget.
    assert instance_b.hit("198.51.100.4") is None

    instance_a.clear()
    assert instance_b.hit("203.0.113.7") is None


def test_redis_limiter_falls_back_to_local_when_redis_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("app.ratelimit.time.time", lambda: 1_000_000.0)
    limiter = RedisFixedWindowLimiter(BrokenRedis(), limit=1, window_s=60, prefix="audit")
    assert limiter.hit("203.0.113.7") is None
    assert limiter.hit("203.0.113.7") is not None
