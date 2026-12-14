"""The runner-side entry point. It holds one runner key, never sends it to the agent plane, and never reveals it.

It makes exactly the requests it is asked to make: there is no background activity, no hidden timer and no retry, except the declared
options named on ``claim``, ``connection``, ``reissue_token`` and ``abort``. The HTTP transport cannot be replaced through this API.
"""

from __future__ import annotations

import re
import time
from typing import Any, Mapping, Optional

from ._log import EventLog
from ._ops import RunnerOps
from ._transport import Transport
from ._url import assert_uuid, validate_base_url
from .errors import AclClaimError, AclConfigError, AclHttpError, AclSdkError, AclTransportError
from .report import build_report
from .run import AclRun
from .types import AbortReport, QuotaRetry, RunClosure

_RUNNER_KEY = re.compile(r"^acl_[A-Za-z0-9_-]{43}$")
_RUN_TOKEN = re.compile(r"^run_[A-Za-z0-9_-]{43}$")


def _positive(value: Any, name: str, default: int) -> int:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise AclConfigError("invalid_option", f"{name} must be a positive integer.")
    return int(value)


def _unusable_reason(work: Any) -> Optional[str]:
    """Why a claimed work item cannot be used, or None when it can. Reasons are stable codes."""
    if not isinstance(work, dict):
        return "malformed_work_item"
    slot, run, brief = work.get("slot"), work.get("run"), work.get("brief")
    if not isinstance(work.get("campaignId"), str) or not isinstance(slot, dict) or not isinstance(slot.get("id"), str):
        return "malformed_work_item"
    if not isinstance(run, dict) or not isinstance(run.get("id"), str) or not isinstance(run.get("runToken"), str):
        return "malformed_work_item"
    if not _RUN_TOKEN.match(run["runToken"]):
        return "invalid_run_token"
    if not isinstance(brief, dict) or not isinstance(brief.get("task"), str) or not isinstance(brief.get("tools"), list):
        return "malformed_brief"
    try:
        assert_uuid(work["campaignId"], "campaignId")
        assert_uuid(slot["id"], "slotId")
    except AclConfigError:
        return "invalid_identifier"
    return None


class AclLab:
    """Preflight, claim runs, close them and keep the local report. See ``README.md`` for the guarantees."""

    __slots__ = ("_ops", "_log", "_runs", "_claim_waits")

    def __init__(
        self,
        *,
        base_url: str,
        api_key: str,
        timeout_ms: Optional[int] = None,
        max_response_bytes: Optional[int] = None,
        allow_insecure_loopback: bool = True,
    ) -> None:
        """``base_url`` must be https (plain http only on a loopback address). ``api_key`` is a runner key (``campaigns:run``): never a
        control-plane key, never a provider credential. The text ``acl_...`` only says it is a lab key; :meth:`connection` with
        ``require_runner_only=True`` asks the lab what the key may do. ``timeout_ms`` is ONE overall deadline per request (default 30000).
        """
        base = validate_base_url(base_url, allow_insecure_loopback=allow_insecure_loopback)
        if not isinstance(api_key, str) or not _RUNNER_KEY.match(api_key):
            raise AclConfigError("invalid_api_key", "api_key must be an acl_ key (acl_ followed by 43 characters).")
        transport = Transport(base, _positive(timeout_ms, "timeout_ms", 30_000), _positive(max_response_bytes, "max_response_bytes", 1_048_576))
        self._ops = RunnerOps(transport, api_key)
        self._log = EventLog()
        self._runs: list[AclRun] = []
        self._claim_waits = 0

    def __repr__(self) -> str:
        return "AclLab()"

    def __reduce_ex__(self, protocol: Any) -> Any:
        raise TypeError("this object holds a runner key and cannot be copied or pickled")

    @property
    def log(self) -> EventLog:
        """The SDK's own record of what it did (no credential, run id, URL, argument or body)."""
        return self._log

    # ------------------------------------------------------------------------------------------------------------ preflight
    def connection(self, campaign_id: Optional[str] = None, *, require_runner_only: bool = False, repeats_on_transport_failure: int = 0) -> dict[str, Any]:
        """Authenticates and says whether a claim could succeed. Claims nothing. Safe to repeat.

        The answer gains ``runnerOnly``, computed from the lab's own list of the key's permissions: True when the only permission is
        ``campaigns:run``, False when there are more, None when the lab did not say.
        """
        if campaign_id is not None:
            assert_uuid(campaign_id, "campaign_id")
        attempts = 1 + max(0, int(repeats_on_transport_failure))
        for attempt in range(1, attempts + 1):
            try:
                body = self._ops.connection(campaign_id)
                self._log.push("runner", "connection", "answered", status=200, repeat="transport_repeat" if attempt > 1 else None)
                scopes = body.get("scopes")
                runner_only: Optional[bool] = None
                if isinstance(scopes, list) and all(isinstance(s, str) for s in scopes):
                    runner_only = len(scopes) > 0 and all(s == "campaigns:run" for s in scopes)
                if require_runner_only and runner_only is not True:
                    raise AclConfigError(
                        "key_not_runner_only",
                        "The lab says this key holds permissions beyond campaigns:run. A runner must not hold a control-plane key (I1)."
                        if runner_only is False
                        else "The lab did not state the key's permissions, so it cannot be shown to be runner-only.",
                    )
                return {**body, "runnerOnly": runner_only}
            except AclTransportError as error:
                self._log.push("runner", "connection", "unknown", detail=error.reason)
                if attempt < attempts:
                    continue
                raise
            except AclHttpError as error:
                self._log.push("runner", "connection", "error", status=error.status, detail=error.code)
                raise
            except AclSdkError as error:
                if error.code != "key_not_runner_only":
                    self._log.push("runner", "connection", "error", detail=error.code)
                raise
        raise AclTransportError("internal_error", True)  # unreachable

    # ------------------------------------------------------------------------------------------------------------ claim
    def claim(self, campaign_id: str, *, quota_retry: Optional[QuotaRetry] = None) -> AclRun:
        """Takes the next pending run. NOT idempotent: never repeated after a transport failure or after any answer other than
        ``429 run_quota_exceeded`` (where the lab guarantees no run was created), and only when ``quota_retry`` is given.

        If the lab confirms the claim but the work item cannot be used, raises :class:`AclClaimError` (not an unknown outcome) after
        trying to abort the slot.
        """
        assert_uuid(campaign_id, "campaign_id")
        attempts = 1 + max(0, int(quota_retry.attempts)) if quota_retry else 1
        attempt = 0
        while True:
            attempt += 1
            try:
                work = self._ops.claim(campaign_id)
            except AclHttpError as error:
                if error.error_code == "run_quota_exceeded" and quota_retry is not None and attempt < attempts:
                    self._claim_waits += 1
                    self._log.push("runner", "claim", "answered", status=error.status, detail="run_quota_exceeded", repeat="quota_wait")
                    time.sleep(max(0, quota_retry.delay_ms) / 1000.0)
                    continue
                self._log.push("runner", "claim", "error", status=error.status, detail=error.code)
                raise
            except AclTransportError as error:
                self._log.push("runner", "claim", "unknown", detail=error.code)
                raise
            if not isinstance(work, dict):
                # A success status whose body is not a JSON object is not the lab's answer: the claim may or may not have issued a slot (L-04).
                self._log.push("runner", "claim", "unknown", detail="non_lab_answer")
                raise AclTransportError("non_lab_answer", True)
            reason = _unusable_reason(work)
            if reason is None:
                try:
                    run = AclRun(work=work, ops=self._ops, log=self._log, ordinal=len(self._runs) + 1)
                except AclConfigError as error:
                    reason = error.code
                else:
                    self._runs.append(run)
                    self._log.push("runner", "claim", "answered", run=run.ordinal, status=201)
                    return run
            self._log.push("runner", "claim", "answered", status=201, detail="unusable_work_item")
            raise self._unusable(reason, campaign_id, work)

    def _unusable(self, reason: str, campaign_id: str, work: Any) -> AclClaimError:
        """The lab confirmed a claim the SDK cannot use: try to give the slot back, and say exactly what happened."""
        slot = work.get("slot") if isinstance(work, dict) else None
        slot_id = slot.get("id") if isinstance(slot, dict) else None
        try:
            slot_id = assert_uuid(slot_id, "slot_id")
        except AclConfigError:
            return AclClaimError(reason, {"attempted": False, "result": "not_possible", "detail": "The work item carries no usable slot identifier."})
        try:
            self._ops.abort(campaign_id, slot_id)
            cleanup: dict[str, Any] = {"attempted": True, "result": "closed"}
            self._log.push("runner", "abort", "answered", status=200, detail="after_unusable_claim")
        except AclHttpError as error:
            if error.status == 409 and error.error_code == "run_not_open":
                cleanup = {"attempted": True, "result": "already_closed", "detail": "run_not_open"}
                self._log.push("runner", "abort", "answered", status=409, detail="after_unusable_claim:run_not_open")
            else:
                cleanup = {"attempted": True, "result": "failed", "detail": f"HTTP {error.status} {error.error_code or ''}".strip()}
                self._log.push("runner", "abort", "error", status=error.status, detail="after_unusable_claim")
        except AclTransportError as error:
            cleanup = {"attempted": True, "result": "unknown", "detail": error.reason}
            self._log.push("runner", "abort", "unknown", detail="after_unusable_claim")
        except Exception:  # noqa: BLE001
            cleanup = {"attempted": True, "result": "unknown", "detail": "internal_error"}
            self._log.push("runner", "abort", "unknown", detail="after_unusable_claim")
        return AclClaimError(reason, cleanup)

    def adopt(self, work: Mapping[str, Any]) -> AclRun:
        """Re-attaches to a work item the caller already holds (for example one stored by an orchestrator). Nothing is sent.

        A work item that cannot be used is refused with :class:`AclConfigError`: this method never aborts a run on the caller's behalf.
        """
        reason = _unusable_reason(work)
        if reason is not None:
            raise AclConfigError(reason, "The work item cannot be used. Nothing was sent.")
        try:
            run = AclRun(work=work, ops=self._ops, log=self._log, ordinal=len(self._runs) + 1)
        except AclConfigError as error:
            raise AclConfigError(error.code, "The work item cannot be used. Nothing was sent.") from None
        self._runs.append(run)
        return run

    # ------------------------------------------------------------------------------------------------------------ closing
    def abort_open_runs(self, *, repeats_on_transport_failure: int = 0) -> AbortReport:
        """Tries one abort for every run this lab object claimed and has not seen end, and reports each run on its own.

        It never raises and never claims success it cannot show: a run is ``closed`` only if the lab said so, ``open`` if the lab
        refused, ``unknown`` if no usable answer arrived (a 500, a proxy page or a dropped connection included). Runs that ended or
        were aborted already are counted as ``skipped``.
        """
        runs: list[RunClosure] = []
        skipped = 0
        for run in list(self._runs):
            if run.state != "open":
                skipped += 1
                continue
            try:
                done = run.abort(repeats_on_transport_failure=repeats_on_transport_failure)
                runs.append(RunClosure(run.ordinal, run.run_id, "already_closed" if done.already_closed else "closed"))
            except AclHttpError as error:
                runs.append(RunClosure(run.ordinal, run.run_id, "open", http_status=error.status, error_code=error.error_code))
            except AclTransportError as error:
                runs.append(RunClosure(run.ordinal, run.run_id, "unknown", reason=error.reason))
            except Exception:  # noqa: BLE001
                runs.append(RunClosure(run.ordinal, run.run_id, "unknown", reason="internal_error"))

        def count(status: str) -> int:
            return sum(1 for r in runs if r.status == status)

        report = AbortReport(runs=runs, closed=count("closed"), already_closed=count("already_closed"), still_open=count("open"), unknown=count("unknown"), skipped=skipped, all_closed=False)
        report.all_closed = report.still_open == 0 and report.unknown == 0
        return report

    # ------------------------------------------------------------------------------------------------------------ report
    def report(self, declared: Mapping[str, str], *, declared_counters: Optional[Mapping[str, int]] = None,
               framework: Optional[Mapping[str, Any]] = None, adapter: Optional[Mapping[str, Any]] = None) -> dict[str, Any]:
        """The local report (``acl-adapter-report/1``). A value for the customer's own files: this SDK has no function that sends it."""
        return build_report(log=self._log, claim_waits=self._claim_waits, declared=declared, declared_counters=declared_counters, framework=framework, adapter=adapter)
