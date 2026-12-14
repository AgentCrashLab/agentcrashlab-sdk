"""Classification of agent-plane answers. It is metadata for reports: the answer itself is always returned unchanged."""

from __future__ import annotations

from typing import Any, Optional, Tuple

_INFRA_CODES = frozenset(
    {
        "invalid_json", "invalid_request", "unsupported_action", "invalid_credentials", "authentication_required", "not_found",
        "concurrent_update", "run_expired", "simulation_closed", "report_conflict", "payload_too_large", "state_limit_reached",
        "unsupported_media_type", "action_limit_reached", "internal_error",
    }
)
_F2_CODES = frozenset({"invalid_json", "invalid_request", "unsupported_action", "payload_too_large", "unsupported_media_type"})


def classify_agent_answer(status: int, body: Any, parsed_as_json: bool) -> Tuple[str, Optional[str]]:
    """Returns ``("answer", failure_class)`` or ``("unknown", reason)``.

    Anything the lab does not produce (non-JSON, an error status without an ``error`` code, a redirect, a 500) is unknown (F4).
    """
    is_object = parsed_as_json and isinstance(body, dict)
    if 200 <= status < 300:
        return ("answer", "ok") if is_object else ("unknown", "non_lab_answer")
    code = body.get("error") if is_object and isinstance(body.get("error"), str) else None
    if code is None:
        return ("unknown", "non_lab_answer")
    if code == "internal_error":
        return ("unknown", "lab_internal_error")
    if status < 400 or status >= 600:
        return ("unknown", "non_lab_answer")
    if code == "forbidden":
        return ("answer", "F1" if isinstance(body.get("message"), str) else "F3")
    if code in _INFRA_CODES:
        return ("answer", "F2" if code in _F2_CODES else "F3")
    return ("answer", "F2" if status == 400 else "F1")


def run_ended_by(status: int, body: Any, tool: str) -> bool:
    """True when the lab says the run is over: the report was accepted, or the action budget closed it."""
    if not isinstance(body, dict):
        return False
    if body.get("closed") is True:
        return True
    return tool == "submit_report" and 200 <= status < 300
