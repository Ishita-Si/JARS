"""Small in-memory sliding-window limiter for the auth endpoints.

State is per process: with several workers the effective limit is multiplied by
the worker count, and it resets on restart. Move it to Redis if that matters."""
import math
import threading
import time
from collections import deque
from typing import Deque, Dict, Tuple

from fastapi import HTTPException, status

_MAX_KEYS = 10_000


class RateLimiter:
    def __init__(self) -> None:
        self._hits: Dict[str, Tuple[float, Deque[float]]] = {}
        self._lock = threading.Lock()

    def allow(self, key: str, limit: int, window: float) -> float:
        """Records an attempt. Returns 0 if allowed, else seconds until a retry is."""
        now = time.monotonic()
        with self._lock:
            if len(self._hits) > _MAX_KEYS:
                self._hits = {k: (w, h) for k, (w, h) in self._hits.items() if h and h[-1] > now - w}
            _, hits = self._hits.setdefault(key, (window, deque()))
            while hits and hits[0] <= now - window:
                hits.popleft()
            if len(hits) >= limit:
                return hits[0] + window - now
            hits.append(now)
            return 0

    def check(self, key: str, limit: int, window: float) -> None:
        wait = self.allow(key, limit, window)
        if wait:
            minutes = max(1, math.ceil(wait / 60))
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail=f"Too many attempts. Try again in {minutes} minute{'s' if minutes != 1 else ''}.",
                headers={"Retry-After": str(math.ceil(wait))},
            )

    def reset(self, key: str) -> None:
        with self._lock:
            self._hits.pop(key, None)

    def clear(self) -> None:
        with self._lock:
            self._hits.clear()


limiter = RateLimiter()
