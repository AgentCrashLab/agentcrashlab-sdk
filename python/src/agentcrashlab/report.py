"""The local report (``acl-adapter-report/1``): a value for the customer's own files. This SDK has no function that sends it anywhere."""

from __future__ import annotations

import re
from typing import Any, Mapping, Optional

from ._log import EventLog
from .errors import AclConfigError
from .version import CONTRACT_ID, REPORT_SCHEMA, SDK_NAME, SDK_VERSION

_KEY = re.compile(r"^[A-Za-z][A-Za-z0-9_.-]{0,39}$")
_CREDENTIAL = re.compile(r"\b(?:acl|run)_[A-Za-z0-9_-]{20,}")
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")


def validate_declared(settings: Any) -> dict[str, str]:
    """Same limits the lab applies to declared configuration, plus a credential scan. Raises on anything that does not fit."""
    if not isinstance(settings, Mapping):
        raise AclConfigError("invalid_declared", "declared settings must be a flat mapping.")
    if len(settings) > 20:
        raise AclConfigError("invalid_declared", "At most 20 declared settings.")
    out: dict[str, str] = {}
    for key, value in settings.items():
        if not isinstance(key, str) or not _KEY.match(key):
            raise AclConfigError("invalid_declared", "A declared key is not valid.")
        if not isinstance(value, str) or len(value) > 200 or _CONTROL.search(value):
            raise AclConfigError("invalid_declared", f"Declared value for '{key}' must be a string of at most 200 characters without control characters.")
        if _CREDENTIAL.search(value):
            raise AclConfigError("invalid_declared", f"Declared value for '{key}' looks like a credential and was refused.")
        out[key] = value
    return out


def _name_version(what: str, value: Optional[Mapping[str, Any]]) -> Optional[dict[str, str]]:
    if value is None:
        return None
    if not isinstance(value, Mapping) or "name" not in value:
        raise AclConfigError("invalid_declared", f"{what} must be a mapping with a name and an optional version.")
    out = {"name": _text(f"{what}.name", value["name"])}
    if value.get("version") is not None:
        out["version"] = _text(f"{what}.version", value["version"])
    return out


def _text(label: str, value: Any) -> str:
    if not isinstance(value, str) or not value or len(value) > 200 or _CONTROL.search(value):
        raise AclConfigError("invalid_declared", f"{label} must be a non-empty string of at most 200 characters without control characters.")
    if _CREDENTIAL.search(value):
        raise AclConfigError("invalid_declared", f"{label} looks like a credential and was refused.")
    return value


def _label(peak: int) -> str:
    return "none" if peak == 0 else "concurrent" if peak > 1 else "sequential"


def build_report(*, log: EventLog, claim_waits: int, declared: Any, declared_counters: Optional[Mapping[str, int]] = None,
                 framework: Optional[Mapping[str, Any]] = None, adapter: Optional[Mapping[str, Any]] = None) -> dict[str, Any]:
    framework_nv = _name_version("framework", framework)
    adapter_nv = _name_version("adapter", adapter)
    calls: dict[str, dict[str, Any]] = {}
    tool_calls = unknown = transport_repeats = refused = 0
    for entry in list(log.entries):
        if entry.get("repeat") == "transport_repeat":
            transport_repeats += 1
        if entry["op"] != "tool" or "tool" not in entry:
            continue
        tool_calls += 1
        bucket = calls.setdefault(entry["tool"], {"count": 0, "statuses": {}, "unknown": 0})
        bucket["count"] += 1
        if "status" in entry:
            bucket["statuses"][str(entry["status"])] = bucket["statuses"].get(str(entry["status"]), 0) + 1
        if entry["outcome"] == "unknown":
            bucket["unknown"] += 1
            unknown += 1
        if entry["outcome"] == "refused_locally":
            refused += 1
    per_run: list[dict[str, Any]] = [
        {"run": r.ordinal, "toolCalls": r.tool_calls, "peakInFlight": r.peak_in_flight, "observed": _label(r.peak_in_flight), "declaredModes": list(r.modes)}
        for r in list(log.runs)
    ]
    counters = dict(declared_counters or {})
    for name, value in counters.items():
        if not _KEY.match(name) or isinstance(value, bool) or not isinstance(value, int) or value < 0:
            raise AclConfigError("invalid_declared", "A declared counter must have a valid name and a non-negative integer value.")
    peak = max([0, *[r["peakInFlight"] for r in per_run]])
    report: dict[str, Any] = {
        "schema": REPORT_SCHEMA,
        "contract": CONTRACT_ID,
        "localOnly": True,
        "sdk": {"name": SDK_NAME, "version": SDK_VERSION},
    }
    if framework_nv:
        report["framework"] = framework_nv
    if adapter_nv:
        report["adapter"] = adapter_nv
    report["declared"] = validate_declared(declared)
    report["observed"] = {
        "calls": calls,
        "counters": {"toolCalls": tool_calls, "unknownOutcomes": unknown, "claimWaits": claim_waits, "transportRepeats": transport_repeats, "refusedLocally": refused, "infraRepeats": 0},
        "parallelism": {"peakInFlight": peak, "observed": _label(peak), "declaredModes": [m for r in per_run for m in r["declaredModes"]], "perRun": per_run},
    }
    report["declaredCounters"] = counters
    return report
