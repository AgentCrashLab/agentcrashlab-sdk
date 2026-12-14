"""The requests the SDK makes, one function each. This is the only place that holds the runner key.

Every function makes exactly one request. A complete answer that is an error is raised as :class:`AclHttpError` (the lab refused: the
operation had no effect, ``applied == "no"``); an answer that is not the lab's (no body, not JSON, a 5xx, no ``error`` code, a redirect)
is an unknown outcome, raised as :class:`AclTransportError`.
"""

from __future__ import annotations

import json
from typing import Any, NoReturn, Optional

from ._transport import RawResponse, Transport
from .errors import AclHttpError, AclTransportError

EXPOSED_HEADERS = ("retry-after", "etag", "age", "expires", "last-modified", "location", "warning", "x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset")


def _reject_constant(name: str) -> Any:
    raise ValueError(name)


def parse_json(raw: bytes) -> tuple[bool, Any]:
    """``(True, value)`` when the bytes are one JSON document (NaN and Infinity are not JSON), else ``(False, None)``."""
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        return False, None
    if not text.strip():
        return False, None
    try:
        return True, json.loads(text, parse_constant=_reject_constant)
    except (ValueError, RecursionError):
        return False, None


def _object(value: Any) -> Optional[dict[str, Any]]:
    return value if isinstance(value, dict) else None


def _raise_for(response: RawResponse) -> NoReturn:
    ok, body = parse_json(response.body)
    obj = _object(body) if ok else None
    code = obj["error"] if obj is not None and isinstance(obj.get("error"), str) else None
    if response.status >= 500 or code is None:
        raise AclTransportError("non_lab_answer", True)
    raise AclHttpError(response.status, code, obj, "F3", "no")


class RunnerOps:
    __slots__ = ("_transport", "_key")

    def __init__(self, transport: Transport, key: str) -> None:
        self._transport = transport
        self._key = key

    def __repr__(self) -> str:
        return "RunnerOps()"

    def __reduce_ex__(self, protocol: Any) -> Any:
        raise TypeError("this object holds a credential and cannot be copied or pickled")

    def _runner(self, method: str, path: str) -> RawResponse:
        return self._transport.request(method, path, {"x-acl-api-key": self._key})

    # ------------------------------------------------------------------ runner plane
    def connection(self, campaign_id: Optional[str]) -> dict[str, Any]:
        response = self._runner("GET", "/api/connection" + (f"?campaign={campaign_id}" if campaign_id else ""))
        if not 200 <= response.status < 300:
            _raise_for(response)
        ok, body = parse_json(response.body)
        obj = _object(body) if ok else None
        if obj is None:
            raise AclTransportError("non_lab_answer", True)
        return obj

    def claim(self, campaign_id: str) -> Any:
        """The parsed answer of a successful claim, whatever it is (the caller decides whether it is usable); raises on a refusal."""
        response = self._runner("POST", f"/api/campaigns/{campaign_id}/claim")
        if not 200 <= response.status < 300:
            _raise_for(response)
        ok, body = parse_json(response.body)
        return body if ok else None

    def reissue(self, campaign_id: str, slot_id: str) -> dict[str, Any]:
        response = self._runner("POST", f"/api/campaigns/{campaign_id}/runs/{slot_id}/token")
        if not 200 <= response.status < 300:
            _raise_for(response)
        ok, body = parse_json(response.body)
        obj = _object(body) if ok else None
        if obj is None:
            raise AclTransportError("non_lab_answer", True)
        return obj

    def abort(self, campaign_id: str, slot_id: str) -> None:
        """One abort request.

        A success is the lab's own shape, ``{"run": {"id": <this slot>, "status": <anything but "issued">}}``. Any other 2xx (a proxy
        page, an empty body, a different JSON, a run still ``issued``) is NOT evidence that the run is closed and is an unknown outcome.
        A run that was already closed answers 409 ``run_not_open`` instead (an :class:`AclHttpError`, handled by the caller).
        """
        response = self._runner("POST", f"/api/campaigns/{campaign_id}/runs/{slot_id}/abort")
        if not 200 <= response.status < 300:
            _raise_for(response)
        ok, body = parse_json(response.body)
        obj = _object(body) if ok else None
        run = _object(obj.get("run")) if obj is not None else None
        status = run.get("status") if run is not None else None
        if run is None or run.get("id") != slot_id or not isinstance(status, str) or status in ("", "issued"):
            raise AclTransportError("non_lab_answer", True)

    # ------------------------------------------------------------------ agent plane (the run token only; the API key is not sent)
    def call_tool(self, actions_path: str, token: str, tool: str, args: dict[str, Any]) -> tuple[int, Any, bool, dict[str, str]]:
        payload = json.dumps({"type": tool, **args}, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode("utf-8")
        response = self._transport.request("POST", actions_path, {"content-type": "application/json", "x-acl-run-token": token}, payload)
        parsed, body = parse_json(response.body)
        headers = {name: response.headers[name] for name in EXPOSED_HEADERS if name in response.headers}
        return response.status, body, parsed, headers
