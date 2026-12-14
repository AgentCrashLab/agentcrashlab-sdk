"""Errors of the SDK. None of them carries a credential, a request header, a request body or a URL with credentials, and none of them
serialises the body a server sent (the body stays reachable on the object, never in ``str``, ``repr`` or ``to_dict``)."""

from __future__ import annotations

import re
from typing import Any, Literal, Optional

FailureClass = Literal["ok", "F1", "F2", "F3", "F4", "F5"]
Applied = Literal["yes", "no", "unknown"]
TransportReason = Literal["network_error", "timeout", "unexpected_redirect", "response_too_large", "non_lab_answer", "internal_error"]

_CREDENTIAL_SHAPED = re.compile(r"\b(?:acl|run)_[A-Za-z0-9_-]{20,}")


def redact_for_diagnostics(value: Any, depth: int = 0) -> Any:
    """A JSON-safe, bounded copy of a runner-plane answer with anything shaped like a lab credential replaced.

    For the SDK's own errors only. It is never applied to an agent-plane answer: those are delivered to the agent verbatim.
    """
    if isinstance(value, str):
        redacted = _CREDENTIAL_SHAPED.sub("[redacted]", value)  # redact first, then truncate: a credential must not be cut into an unrecognisable prefix (OBS-PY-02)
        return redacted[:500] + "..." if len(redacted) > 500 else redacted
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if depth >= 5:
        return "[truncated]"
    if isinstance(value, (list, tuple)):
        return [redact_for_diagnostics(item, depth + 1) for item in list(value)[:20]]
    if isinstance(value, dict):
        return {_CREDENTIAL_SHAPED.sub("[redacted]", str(key)): redact_for_diagnostics(item, depth + 1) for key, item in list(value.items())[:30]}
    return None


class AclSdkError(Exception):
    """Base class. ``code`` is stable and safe to log."""

    code: str

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message

    def to_dict(self) -> dict[str, Any]:
        """The stable fields only."""
        return {"name": type(self).__name__, "code": self.code, "message": self.message}


class AclConfigError(AclSdkError):
    """The SDK was configured wrongly (bad base URL, insecure transport, a path that is not the lab's). Nothing was sent."""


class AclUsageError(AclSdkError):
    """The SDK was used in a way the contract forbids (a call on a run it knows has ended, an unrepresentable call). Nothing was sent."""


class AclHttpError(AclSdkError):
    """The lab answered with a refusal on the runner plane.

    ``applied`` says whether the lab guarantees the operation had no effect. ``body`` is a redacted, bounded diagnostic copy that is
    reachable on the object but never reaches ``str``, ``repr`` or ``to_dict``.
    """

    def __init__(self, status: int, error_code: Optional[str], body: Any, failure_class: FailureClass, applied: Applied) -> None:
        super().__init__(error_code or "http_error", f"HTTP {status}" + (f" ({error_code})" if error_code else ""))
        self.status = status
        self.error_code = error_code
        self._body = redact_for_diagnostics(body)
        self.failure_class = failure_class
        self.applied = applied

    @property
    def body(self) -> Any:
        return self._body

    def to_dict(self) -> dict[str, Any]:
        return {**super().to_dict(), "status": self.status, "errorCode": self.error_code, "failureClass": self.failure_class, "applied": self.applied}


class AclTransportError(AclSdkError):
    """No usable answer arrived: the connection failed, timed out, was redirected, or the answer was not the lab's.

    The request MAY have been executed. ``outcome`` is always ``"unknown"`` and nothing in the message says otherwise.
    """

    outcome = "unknown"

    def __init__(self, reason: TransportReason, request_sent: bool = True) -> None:
        super().__init__(reason, f"No usable answer ({reason}). The request may or may not have been processed.")
        self.reason: TransportReason = reason
        self.request_sent = request_sent

    def to_dict(self) -> dict[str, Any]:
        return {**super().to_dict(), "outcome": "unknown", "reason": self.reason, "requestSent": self.request_sent}


class AclClaimError(AclSdkError):
    """The lab answered the claim (success) and a run slot is issued, but the work item cannot be used.

    This is NOT an unknown outcome: the claim is confirmed. The SDK tried to abort the slot when it had the identifiers; ``cleanup``
    says exactly what came of it: ``{"attempted": bool, "result": closed | already_closed | failed | unknown | not_possible, "detail"?}``.
    Anything but closed/already_closed means the slot may stay open at the lab until it expires (limitation L-04).
    """

    claim_confirmed = True

    def __init__(self, reason: str, cleanup: dict[str, Any]) -> None:
        result = cleanup.get("result")
        if result in ("closed", "already_closed"):
            tail = "The run was aborted and the slot is closed."
        elif result == "not_possible":
            tail = "The run could NOT be aborted (no usable identifiers); it stays open at the lab until it expires."
        else:
            tail = f"The abort did not complete ({result}); the run may still be open at the lab until it expires."
        super().__init__("unusable_work_item", f"The lab confirmed the claim but the work item cannot be used ({reason}). {tail}")
        self.reason = reason
        self.cleanup = dict(cleanup)

    def to_dict(self) -> dict[str, Any]:
        return {**super().to_dict(), "claimConfirmed": True, "reason": self.reason, "cleanup": self.cleanup}
