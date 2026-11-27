"""In-memory per-user session store and a global daily usage budget.

Uploaded documents are kept in RAM only (never written to disk) and expire
after a TTL. This requires a single worker process; to scale horizontally,
move sessions to Redis or a vector DB.
"""

import secrets
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from datetime import time as dtime

import numpy as np

from app.pdf import Chunk


@dataclass
class Session:
    files: list[dict]
    chunks: list[Chunk]
    vectors: np.ndarray
    last_used: float = field(default_factory=time.monotonic)


class SessionStore:
    def __init__(self, ttl_seconds: int, max_sessions: int) -> None:
        self._ttl = ttl_seconds
        self._max = max_sessions
        self._data: OrderedDict[str, Session] = OrderedDict()
        self._lock = threading.Lock()

    def create(self, session: Session) -> str:
        sid = secrets.token_urlsafe(32)
        with self._lock:
            self._purge_expired()
            self._data[sid] = session
            while len(self._data) > self._max:
                self._data.popitem(last=False)  # evict least recently used
        return sid

    def get(self, sid: str) -> Session | None:
        with self._lock:
            session = self._data.get(sid)
            if session is None:
                return None
            if time.monotonic() - session.last_used > self._ttl:
                del self._data[sid]
                return None
            session.last_used = time.monotonic()
            self._data.move_to_end(sid)
            return session

    def delete(self, sid: str) -> None:
        with self._lock:
            self._data.pop(sid, None)

    def __len__(self) -> int:
        return len(self._data)

    def _purge_expired(self) -> None:
        now = time.monotonic()
        for sid in [k for k, s in self._data.items() if now - s.last_used > self._ttl]:
            del self._data[sid]


def seconds_until_utc_midnight() -> int:
    now = datetime.now(UTC)
    tomorrow = datetime.combine(now.date() + timedelta(days=1), dtime.min, tzinfo=UTC)
    return int((tomorrow - now).total_seconds())


class UserQuota:
    """Per-user (per-IP) daily question allowance, reset at UTC midnight."""

    def __init__(self, limit: int) -> None:
        self.limit = limit
        self._day = datetime.now(UTC).date()
        self._used: dict[str, int] = {}
        self._lock = threading.Lock()

    def _roll(self) -> None:
        today = datetime.now(UTC).date()
        if today != self._day:
            self._day, self._used = today, {}

    def used(self, key: str) -> int:
        with self._lock:
            self._roll()
            return self._used.get(key, 0)

    def consume(self, key: str) -> bool:
        with self._lock:
            self._roll()
            if self._used.get(key, 0) >= self.limit:
                return False
            self._used[key] = self._used.get(key, 0) + 1
            return True

    def refund(self, key: str) -> None:
        with self._lock:
            if self._used.get(key, 0) > 0:
                self._used[key] -= 1

    def snapshot(self, key: str) -> dict:
        used = self.used(key)
        return {
            "used": used,
            "limit": self.limit,
            "remaining": max(0, self.limit - used),
            "resets_in_seconds": seconds_until_utc_midnight(),
        }


class DailyBudget:
    """Global cap on LLM calls per UTC day, a backstop against distributed abuse."""

    def __init__(self, limit: int) -> None:
        self._limit = limit
        self._day = datetime.now(UTC).date()
        self._used = 0
        self._lock = threading.Lock()

    def consume(self) -> bool:
        with self._lock:
            today = datetime.now(UTC).date()
            if today != self._day:
                self._day, self._used = today, 0
            if self._used >= self._limit:
                return False
            self._used += 1
            return True

    def refund(self) -> None:
        with self._lock:
            self._used = max(0, self._used - 1)
