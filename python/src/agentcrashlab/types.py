"""Public types of the SDK. JSON values are kept as the lab sent them; nothing is renamed or reshaped."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal, Mapping, Optional, Sequence, Union

ParallelMode = Literal["sequential", "concurrent"]
AnswerClass = Literal["ok", "F1", "F2", "F3"]

UNKNOWN_NOTE = "The lab may or may not have executed this call. It was not repeated. Check the effect through another tool call only if your agent's task allows it."


class FrozenDict(dict[str, Any]):
    """A dict that cannot be changed. The brief is handed to the agent as exactly what the lab sent (I3), so it is read-only."""

    def _refuse(self, *_args: Any, **_kwargs: Any) -> Any:
        raise TypeError("the brief is read-only: it is exactly what the lab sent")

    __setitem__ = __delitem__ = clear = pop = popitem = setdefault = update = __ior__ = _refuse

    def __reduce__(self) -> Any:
        return (dict, (dict(self),))


def deep_freeze(value: Any) -> Any:
    """A deep, read-only copy of parsed JSON: dicts become FrozenDict, lists become tuples."""
    if isinstance(value, dict):
        return FrozenDict({key: deep_freeze(item) for key, item in value.items()})
    if isinstance(value, (list, tuple)):
        return tuple(deep_freeze(item) for item in value)
    return value


def thaw(value: Any) -> Any:
    """A plain, mutable copy (dicts and lists) of a frozen value, for handing to a framework that wants to own its data."""
    if isinstance(value, dict):
        return {key: thaw(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [thaw(item) for item in value]
    return value


Brief = Mapping[str, Any]
"""The only thing an agent receives: the brief exactly as the lab sent it, every field of it, deeply read-only."""


@dataclass(frozen=True)
class AnsweredResult:
    """A complete answer from the lab, delivered verbatim. The adapter has not waited, repeated or corrected anything."""

    status: int
    body: Any
    headers: Mapping[str, str]
    failure_class: AnswerClass
    run_ended: bool
    outcome: Literal["answered"] = "answered"


@dataclass(frozen=True)
class UnknownResult:
    """No usable answer. The call MAY have been executed by the lab. It was not repeated and nothing here says it was not executed."""

    reason: str
    observed_status: Optional[int] = None
    note: str = UNKNOWN_NOTE
    failure_class: Literal["F4"] = "F4"
    outcome: Literal["unknown"] = "unknown"


@dataclass(frozen=True)
class LocalResult:
    """A call the SDK refused to send (F5, local). Nothing reached the lab. ``reason`` is the stable code of the refusal."""

    reason: str
    message: str
    failure_class: Literal["F5"] = "F5"
    sent: Literal[False] = False
    outcome: Literal["local"] = "local"


ToolResult = Union[AnsweredResult, UnknownResult]
CallOutcome = Union[AnsweredResult, UnknownResult, LocalResult]
"""What one call came to: an answer, an unknown outcome, or a local refusal. Exactly one of the three, always."""


@dataclass(frozen=True)
class ToolCall:
    tool: str
    args: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class BatchItem:
    """One entry of a batch. ``index`` and ``tool`` tie the outcome to the call that was emitted, whatever the other calls did."""

    index: int
    tool: Any
    result: CallOutcome


@dataclass(frozen=True)
class QuotaRetry:
    """Bounded wait-and-repeat of the claim, ONLY after ``429 run_quota_exceeded`` (no run was created)."""

    attempts: int
    delay_ms: int


@dataclass(frozen=True)
class AbortResult:
    already_closed: bool


@dataclass(frozen=True)
class RunClosure:
    ordinal: int
    run_id: str
    status: Literal["closed", "already_closed", "open", "unknown"]
    http_status: Optional[int] = None
    error_code: Optional[str] = None
    reason: Optional[str] = None


@dataclass
class AbortReport:
    runs: Sequence[RunClosure]
    closed: int
    already_closed: int
    still_open: int
    unknown: int
    skipped: int
    all_closed: bool
    """True only when every attempted run is closed or already closed. Never true on the strength of silence."""
