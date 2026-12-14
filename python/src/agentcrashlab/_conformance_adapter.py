"""The Python SDK wired to ``acl-adapter-protocol/1`` so the shared conformance kit can drive it. No framework, no model.

This is NOT a second conformance engine: the rules (C-01 to C-20) and the stand-in lab belong to the kit in ``javascript/kit``; this file only
maps the kit's twelve small JSON messages onto the SDK, exactly as an adapter author would for any framework. It listens on 127.0.0.1 only
and answers only requests that carry the per-run nonce the kit put in ``ACL_KIT_NONCE``.

    node dist/kit/cli.js --json -- python -m agentcrashlab._conformance_adapter --mode concurrent
"""

from __future__ import annotations

import argparse
import hmac
import http.server
import json
import os
import re
import sys
import threading
from typing import Any, Callable

from . import SDK_VERSION, AclLab, AclRun, AclSdkError, QuotaRetry, thaw
from .types import AnsweredResult, CallOutcome, LocalResult

PROTOCOL = "acl-adapter-protocol/1"
MAX_BODY = 1_048_576


class _Session:
    def __init__(self, lab: AclLab, run: AclRun, mode: str) -> None:
        self.lab = lab
        self.run = run
        self.mode = mode
        self.captured: list[str] = []
        self.counters: dict[str, int] = {}
        self.lock = threading.Lock()

    def result(self, outcome: CallOutcome) -> dict[str, Any]:
        """The SDK's three outcomes as the protocol's call result. Answers are passed on as they came."""
        if isinstance(outcome, AnsweredResult):
            view: dict[str, Any] = {"outcome": "answered", "status": outcome.status, "body": outcome.body, "headers": dict(outcome.headers), "failureClass": outcome.failure_class, "runEnded": outcome.run_ended}
        elif isinstance(outcome, LocalResult):
            view = {"outcome": "local", "reason": outcome.reason}
            with self.lock:
                self.counters["clientRejected"] = self.counters.get("clientRejected", 0) + 1
        else:
            view = {"outcome": "unknown", "failureClass": "F4", "reason": outcome.reason}
            if outcome.observed_status is not None:
                view["observedStatus"] = outcome.observed_status
        with self.lock:
            self.captured.append(json.dumps(view))
        return view


def _open(message: dict[str, Any], mode: str) -> _Session:
    lab = AclLab(base_url=message["baseUrl"], api_key=message["apiKey"], allow_insecure_loopback=True, timeout_ms=2000)
    retry = message.get("claimQuotaRetry") or {"attempts": 0, "delayMs": 0}
    quota = QuotaRetry(int(retry["attempts"]), int(retry["delayMs"])) if int(retry["attempts"]) > 0 else None
    return _Session(lab, lab.claim(message["campaignId"], quota_retry=quota), mode)


def _report(session: _Session) -> dict[str, Any]:
    declared = {
        "framework": "none-reference", "framework_version": "n/a", "adapter": "acl-python-reference", "adapter_version": SDK_VERSION,
        "integration_contract": "acl-integration/1", "validation_mode": "framework_default", "client_retries": "none", "guardrails": "none",
        "parallel_tool_calls": session.mode, "adapter_added_tools": "none",
    }
    report = session.lab.report(declared, declared_counters=session.counters)
    return {"declared": report["declared"], "declaredCounters": report["declaredCounters"], "observed": {"counters": report["observed"]["counters"]}}


def _fail(session: _Session, message: str) -> dict[str, Any]:
    session.captured.append(message)
    try:
        session.run.abort()
    except AclSdkError as error:
        session.captured.append(str(error))
    return {}


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", default="sequential", choices=["sequential", "concurrent"])
    options = parser.parse_args(argv)
    nonce = os.environ.get("ACL_KIT_NONCE", "")
    if len(nonce) < 16:
        sys.stderr.write("ACL_KIT_NONCE is missing: refusing to listen without a nonce\n")
        sys.exit(2)
    sessions: dict[str, _Session] = {}
    counter = [0]
    guard = threading.Lock()

    def need(message: dict[str, Any]) -> _Session:
        return sessions[message["session"]]

    def op_open(message: dict[str, Any]) -> Any:
        session = _open(message, options.mode)
        with guard:
            counter[0] += 1
            key = f"s{counter[0]}"
            sessions[key] = session
        return {"session": key}

    def op_call(message: dict[str, Any]) -> Any:
        session = need(message)
        return session.result(session.run.attempt_tool(message["tool"], message.get("args", {})))

    def op_batch(message: dict[str, Any]) -> Any:
        session = need(message)
        items = session.run.call_tools([{"tool": c["tool"], "args": c.get("args", {})} for c in message["calls"]], options.mode)
        return {"results": [session.result(item.result) for item in items]}

    def op_close(message: dict[str, Any]) -> Any:
        sessions.pop(message["session"], None)
        return {}

    def op_shutdown(_message: dict[str, Any]) -> Any:
        threading.Timer(0.02, lambda: os._exit(0)).start()
        return {}

    operations: dict[str, Callable[[dict[str, Any]], Any]] = {
        "hello": lambda _m: {"protocol": PROTOCOL, "name": "acl-python-reference", "version": SDK_VERSION},
        "ping": lambda _m: {},
        "open": op_open,
        "agent_input": lambda m: {"value": thaw(need(m).run.brief)},
        "framework_tools": lambda m: {"value": thaw(need(m).run.brief["tools"])},
        "call": op_call,
        "call_batch": op_batch,
        "fail": lambda m: _fail(need(m), str(m.get("message", ""))),
        "captured": lambda m: {"lines": list(need(m).captured)},
        "report": lambda m: _report(need(m)),
        "close": op_close,
        "shutdown": op_shutdown,
    }

    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_args: Any) -> None:
            pass

        def reply(self, status: int, payload: dict[str, Any]) -> None:
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_POST(self) -> None:  # noqa: N802 - http.server API
            if not hmac.compare_digest((self.headers.get("x-acl-kit-nonce") or "").encode(), nonce.encode()):
                return self.reply(403, {"ok": False, "error": {"message": "bad nonce"}})
            match = re.match(r"^/v1/([a-z_]+)$", self.path)
            if not match or match.group(1) not in operations:
                return self.reply(404, {"ok": False, "error": {"message": "unknown operation"}})
            length = int(self.headers.get("content-length") or 0)
            if length > MAX_BODY:
                return self.reply(413, {"ok": False, "error": {"message": "message too large"}})
            try:
                message = json.loads(self.rfile.read(length) or b"{}")
                return self.reply(200, {"ok": True, "result": operations[match.group(1)](message)})
            except Exception as error:  # noqa: BLE001 - reported to the kit as the adapter's own refusal
                return self.reply(200, {"ok": False, "error": {"message": str(error)[:300]}})

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    sys.stdout.write(json.dumps({"acl_adapter": {"protocol": PROTOCOL, "port": server.server_address[1]}}) + "\n")
    sys.stdout.flush()
    server.serve_forever()


if __name__ == "__main__":
    main()
