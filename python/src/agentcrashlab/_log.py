"""The SDK's own record of what it did, for the local report only.

It holds no credential, no run id, no URL, no argument and no response body: route templates, tool names, statuses and counters.
It is never sent anywhere (obligation I20). Concurrency is measured PER RUN: two runs that merely overlap in time are not a concurrent run.
"""

from __future__ import annotations

import threading
from dataclasses import dataclass, field
from typing import Any, Optional


@dataclass
class RunStats:
    ordinal: int
    in_flight: int = 0
    peak_in_flight: int = 0
    modes: list[str] = field(default_factory=list)
    tool_calls: int = 0


class EventLog:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.entries: list[dict[str, Any]] = []
        self.runs: list[RunStats] = []

    def push(self, plane: str, op: str, outcome: str, *, run: Optional[int] = None, tool: Optional[str] = None, status: Optional[int] = None,
             detail: Optional[str] = None, repeat: Optional[str] = None) -> None:
        entry: dict[str, Any] = {"plane": plane, "op": op, "outcome": outcome}
        for key, value in (("run", run), ("tool", tool), ("status", status), ("detail", detail), ("repeat", repeat)):
            if value is not None:
                entry[key] = value
        with self._lock:
            entry["seq"] = len(self.entries) + 1
            self.entries.append(entry)

    def _stats(self, ordinal: int) -> RunStats:
        for stats in self.runs:
            if stats.ordinal == ordinal:
                return stats
        stats = RunStats(ordinal)
        self.runs.append(stats)
        return stats

    def stats(self, ordinal: int) -> RunStats:
        with self._lock:
            return self._stats(ordinal)

    def begin(self, ordinal: int) -> None:
        with self._lock:
            stats = self._stats(ordinal)
            stats.in_flight += 1
            stats.tool_calls += 1
            stats.peak_in_flight = max(stats.peak_in_flight, stats.in_flight)

    def end(self, ordinal: int) -> None:
        with self._lock:
            self._stats(ordinal).in_flight -= 1

    def mode(self, ordinal: int, mode: str) -> None:
        with self._lock:
            self._stats(ordinal).modes.append(mode)
