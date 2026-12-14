"""One claimed run. The agent holds only ``brief`` and the calls; the run token lives in a private slot and is never returned, logged or
serialised. Obligations: one POST per call, answers returned unchanged, no retry, no wait, no repair."""

from __future__ import annotations

import json
import math
import re
import threading
from typing import Any, Literal, Mapping, Optional, Sequence

from ._classify import classify_agent_answer, run_ended_by
from ._log import EventLog
from ._ops import RunnerOps
from ._url import resolve_actions_path
from .errors import AclConfigError, AclSdkError, AclTransportError, AclUsageError
from .types import AbortResult, AnsweredResult, BatchItem, Brief, CallOutcome, LocalResult, ParallelMode, ToolCall, ToolResult, UnknownResult, deep_freeze

_RUN_TOKEN = re.compile(r"^run_[A-Za-z0-9_-]{43}$")

RunState = Literal["open", "ended", "aborted", "dead"]
_MAX_SAFE_INT = 2**53 - 1


def assert_json_faithful(value: Any, path: str, seen: set[int]) -> None:
    """Raises unless ``value`` survives JSON unchanged in meaning: no NaN, Infinity, tuple, set, bytes, custom class, cycle or non-string key."""
    if value is None or isinstance(value, bool):
        return
    if isinstance(value, str):
        try:
            value.encode("utf-8")
        except UnicodeEncodeError:
            raise AclUsageError("unrepresentable_argument", f"Argument {path} holds a lone surrogate that JSON cannot carry. Nothing was sent.") from None
        return
    if isinstance(value, int):
        if abs(value) > _MAX_SAFE_INT:
            raise AclUsageError("unrepresentable_argument", f"Argument {path} is an integer beyond 2**53-1, which the lab would read inexactly. Nothing was sent.")
        return
    if isinstance(value, float):
        if not math.isfinite(value):
            raise AclUsageError("unrepresentable_argument", f"Argument {path} is not a finite number. Nothing was sent.")
        return
    if isinstance(value, (dict, list)):
        if type(value) not in (dict, list) and not isinstance(value, dict):
            raise AclUsageError("unrepresentable_argument", f"Argument {path} is not a plain dict or list. Nothing was sent.")
        if id(value) in seen:
            raise AclUsageError("unrepresentable_argument", f"Argument {path} contains a cycle. Nothing was sent.")
        seen.add(id(value))
        if isinstance(value, dict):
            for key, item in value.items():
                if not isinstance(key, str):
                    raise AclUsageError("unrepresentable_argument", f"Argument {path} has a key that is not a string. Nothing was sent.")
                assert_json_faithful(key, f"{path}.<key>", seen)
                assert_json_faithful(item, f"{path}.{key}", seen)
        else:
            for index, item in enumerate(value):
                assert_json_faithful(item, f"{path}[{index}]", seen)
        seen.discard(id(value))
        return
    raise AclUsageError("unrepresentable_argument", f"Argument {path} cannot be represented in JSON ({type(value).__name__}). Nothing was sent.")


class AclRun:
    """One run of the lab. Create it with :meth:`AclLab.claim`."""

    __slots__ = ("brief", "run_id", "expires_at", "ordinal", "_token", "_actions_path", "_campaign_id", "_slot_id", "_ops", "_log", "_state", "_calls", "_lock")

    brief: Brief
    run_id: str
    expires_at: Any
    ordinal: int

    def __init__(self, *, work: Mapping[str, Any], ops: RunnerOps, log: EventLog, ordinal: int) -> None:
        run = work["run"]
        self._ops = ops
        self._log = log
        self.ordinal = ordinal
        self._campaign_id: str = work["campaignId"]
        self._slot_id: str = work["slot"]["id"]
        self._token: str = run["runToken"]
        self._actions_path: str = resolve_actions_path(run.get("actionsPath"))
        self.run_id = run["id"]
        self.expires_at = run.get("expiresAt")
        # The agent gets the brief and nothing else (I3): a deep, read-only copy of exactly what the lab sent, every field of it.
        try:
            self.brief = deep_freeze(json.loads(json.dumps(work["brief"])))
        except (TypeError, ValueError) as error:
            raise AclConfigError("invalid_work_item", "The work item's brief is not JSON data. Nothing was sent.") from error
        self._state: RunState = "open"
        self._calls = 0
        self._lock = threading.Lock()
        log.stats(ordinal)

    def __repr__(self) -> str:
        return f"AclRun(run_id={self.run_id!r}, state={self._state!r})"

    def __reduce_ex__(self, protocol: Any) -> Any:
        raise TypeError("this object holds a run token and cannot be copied or pickled")

    @property
    def state(self) -> RunState:
        return self._state

    @property
    def call_count(self) -> int:
        return self._calls

    def control_ref(self) -> dict[str, str]:
        """Control-plane identifiers, for the adapter and never for the agent (the scenario id is deliberately absent)."""
        return {"campaignId": self._campaign_id, "slotId": self._slot_id, "runId": self.run_id}

    def _refuse(self, tool: Any, error: AclSdkError) -> AclSdkError:
        self._log.push("agent", "tool", "refused_locally", run=self.ordinal, tool=tool if isinstance(tool, str) else "?", detail=error.code)
        return error

    def call_tool(self, tool: str, args: Optional[dict[str, Any]] = None) -> ToolResult:
        """One tool call: exactly one POST to the lab's actions route. The answer is returned unchanged whatever its status.

        A missing or unusable answer is returned as :class:`UnknownResult`, never repeated. Raises only when nothing was (or could be)
        sent; use :meth:`attempt_tool` or :meth:`call_tools` to receive that case as a value instead.
        """
        arguments: Any = {} if args is None else args
        try:
            if self._state != "open":
                raise AclUsageError("run_not_open", f"This run is {self._state}. Nothing was sent.")
            if not isinstance(tool, str) or not tool:
                raise AclUsageError("invalid_tool", "tool must be a non-empty string. Nothing was sent.")
            if not isinstance(arguments, dict):
                raise AclUsageError("unrepresentable_argument", "Arguments must be a JSON object (a dict). Nothing was sent.")
            if "type" in arguments:
                raise AclUsageError("argument_named_type", "The wire format reserves the key `type` for the tool name; an argument with that name cannot be sent unchanged. Nothing was sent.")
            assert_json_faithful(arguments, "args", set())
            resolve_actions_path(self._actions_path)
        except (AclUsageError, AclConfigError) as error:
            raise self._refuse(tool, error) from None
        with self._lock:
            self._calls += 1
        self._log.begin(self.ordinal)
        try:
            try:
                status, body, parsed, headers = self._ops.call_tool(self._actions_path, self._token, tool, arguments)
            except Exception as error:  # noqa: BLE001 - whatever failed, the call may have left: it is unknown, never lost
                reason = error.reason if isinstance(error, AclTransportError) else "internal_error"
                self._log.push("agent", "tool", "unknown", run=self.ordinal, tool=tool, detail=reason)
                return UnknownResult(reason=reason)
            kind, detail = classify_agent_answer(status, body, parsed)
            if kind == "unknown":
                self._log.push("agent", "tool", "unknown", run=self.ordinal, tool=tool, status=status, detail=detail)
                return UnknownResult(reason=str(detail), observed_status=status)
            ended = run_ended_by(status, body, tool)
            with self._lock:
                if ended:
                    self._state = "ended"
                elif status == 401 and self._state == "open":  # a late 401 of a sibling call must not turn an ended run into a dead one (OBS-PY-03)
                    self._state = "dead"  # a bad credential is final: the token is closed, expired or replaced
            self._log.push("agent", "tool", "answered", run=self.ordinal, tool=tool, status=status)
            return AnsweredResult(status=status, body=body, headers=headers, failure_class=detail, run_ended=ended)  # type: ignore[arg-type]
        finally:
            self._log.end(self.ordinal)

    def attempt_tool(self, tool: str, args: Optional[dict[str, Any]] = None) -> CallOutcome:
        """Like :meth:`call_tool`, but a call the SDK refuses to send comes back as a :class:`LocalResult` instead of an exception.

        It never raises for anything that happened before the request left; the three outcomes are distinct and exhaustive.
        """
        try:
            return self.call_tool(tool, args)
        except (AclUsageError, AclConfigError) as error:
            return LocalResult(reason=error.code, message=error.message)
        except Exception as error:  # noqa: BLE001 - not a refusal the SDK recognises: whether the request left is unknown
            return UnknownResult(reason=error.code if isinstance(error, AclSdkError) else "internal_error")

    def call_tools(self, calls: Sequence[Any], mode: ParallelMode) -> list[BatchItem]:
        """Several calls the model emitted in one turn. The mode is declared by the caller and is what the adapter does.

        ``"sequential"`` sends each after the previous answer; ``"concurrent"`` sends all at once (one thread each). There is no default
        and no fallback. It never raises because of one call: every call yields one item, in emission order, carrying its own index, tool
        and outcome (answered, unknown or local). An answer already received is never discarded because another call failed.
        Each call is a :class:`ToolCall`, a ``(tool, args)`` pair or a mapping with ``tool`` and ``args``.
        """
        if mode not in ("sequential", "concurrent"):
            raise AclUsageError("mode_required", "mode must be 'sequential' or 'concurrent'. Nothing was sent.")
        if not isinstance(calls, (list, tuple)):
            raise AclUsageError("invalid_calls", "calls must be a list. Nothing was sent.")
        self._log.mode(self.ordinal, mode)

        def split(call: Any) -> tuple[Any, Any]:
            if isinstance(call, ToolCall):
                return call.tool, call.args
            if isinstance(call, Mapping):
                return call.get("tool"), call.get("args", {})
            if isinstance(call, tuple) and len(call) == 2:
                return call[0], call[1]
            return None, {}

        def item(call: Any, index: int) -> BatchItem:
            tool, args = split(call)
            return BatchItem(index=index, tool=tool, result=self.attempt_tool(tool, args))

        if mode == "sequential":
            return [item(call, index) for index, call in enumerate(calls)]
        results: list[Optional[BatchItem]] = [None] * len(calls)

        def work(call: Any, index: int) -> None:
            tool, _args = split(call)
            try:
                results[index] = item(call, index)
            except BaseException:  # noqa: BLE001 - a thread must never swallow its call: the call becomes an unknown outcome
                results[index] = BatchItem(index=index, tool=tool, result=UnknownResult(reason="internal_error"))

        threads = [threading.Thread(target=work, args=(call, index), daemon=True) for index, call in enumerate(calls)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        return [r if r is not None else BatchItem(index=i, tool=None, result=UnknownResult(reason="internal_error")) for i, r in enumerate(results)]

    def reissue_token(self, *, repeats_on_transport_failure: int = 0) -> None:
        """Replaces a lost run token. Only possible before the agent's first call (the lab answers 409 ``run_already_started`` otherwise).

        Safe to repeat after a transport failure when asked to: the end state is a valid token, and the old one dies.
        """
        if self._state != "open":
            raise AclUsageError("run_not_open", f"This run is {self._state}. Nothing was sent.")
        if self._calls > 0:
            raise AclUsageError("run_already_started", "The agent has already made a call; the lab refuses a new token after that. Nothing was sent.")
        attempts = 1 + max(0, int(repeats_on_transport_failure))
        for attempt in range(1, attempts + 1):
            try:
                fresh = self._ops.reissue(self._campaign_id, self._slot_id)
                new_run = fresh.get("run")
                if not isinstance(new_run, dict) or not isinstance(new_run.get("runToken"), str) or not _RUN_TOKEN.match(new_run["runToken"]):
                    raise AclTransportError("non_lab_answer", True)
                path = resolve_actions_path(new_run.get("actionsPath"))
                self._token = new_run["runToken"]
                self._actions_path = path
                self._log.push("runner", "reissue", "answered", run=self.ordinal, status=200, repeat="transport_repeat" if attempt > 1 else None)
                return
            except AclTransportError as error:
                self._log.push("runner", "reissue", "unknown", run=self.ordinal, detail=error.reason)
                if attempt < attempts:
                    continue
                raise
            except AclSdkError as error:
                self._log.push("runner", "reissue", "error", run=self.ordinal, detail=error.code)
                raise

    def abort(self, *, repeats_on_transport_failure: int = 0) -> AbortResult:
        """Gives the run up: the lab closes it, scores it as it stands and marks the slot abandoned.

        Safe to repeat after a transport failure when asked to; a second answer of ``run_not_open`` then means the first attempt had
        already closed it. Raises :class:`AclHttpError` when the lab refuses (the run stays open) or :class:`AclTransportError` when no
        usable answer arrives (unknown: the run may or may not be closed).
        """
        if self._state == "aborted":
            return AbortResult(already_closed=True)
        attempts = 1 + max(0, int(repeats_on_transport_failure))
        repeated = False
        for attempt in range(1, attempts + 1):
            try:
                self._ops.abort(self._campaign_id, self._slot_id)
                self._state = "aborted"
                self._log.push("runner", "abort", "answered", run=self.ordinal, status=200, repeat="transport_repeat" if repeated else None)
                return AbortResult(already_closed=False)
            except AclTransportError as error:
                self._log.push("runner", "abort", "unknown", run=self.ordinal, detail=error.reason)
                if attempt < attempts:
                    repeated = True
                    continue
                raise
            except AclSdkError as error:
                status = getattr(error, "status", None)
                if status == 409 and getattr(error, "error_code", None) == "run_not_open":
                    self._state = "aborted"
                    self._log.push("runner", "abort", "answered", run=self.ordinal, status=status, detail="run_not_open", repeat="transport_repeat" if repeated else None)
                    return AbortResult(already_closed=True)
                self._log.push("runner", "abort", "error", run=self.ordinal, status=status, detail=error.code)
                raise
        raise AclTransportError("internal_error", True)  # unreachable: the loop returns or raises
