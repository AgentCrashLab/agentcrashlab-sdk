"""A scripted stand-in lab on loopback for the tests: records every request exactly and answers what the test says. Standard library only.

Reply forms: ``{"status": 200, "body": {...}, "headers": {...}, "delay": seconds}``, ``{"fault": "close"}`` (drops the connection),
``{"html": 200}`` (a proxy page), ``{"redirect": "<url>"}``, ``{"raw": b"...", "status": 200}``.
"""

from __future__ import annotations

import json
import re
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable

API_KEY = "acl_" + "k" * 43
RUN_TOKEN = "run_" + "t" * 43


class FakeLab:
    def __init__(self, **script: Any) -> None:
        self.script = script
        self.campaign_id = str(uuid.uuid4())
        self.slot_id = str(uuid.uuid4())
        self.run_id = str(uuid.uuid4())
        self.api_key = API_KEY
        self.requests: list[dict[str, Any]] = []
        self._counts: dict[str, int] = {}
        self._lock = threading.Lock()
        self.in_flight = 0
        self.peak = 0
        lab = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_a: Any) -> None:
                pass

            def _serve(self) -> None:
                length = int(self.headers.get("content-length") or 0)
                text = self.rfile.read(length).decode("utf-8") if length else ""
                try:
                    lab._handle(self, text)
                except OSError:
                    pass  # the client gave up (a timeout or a size limit is exactly what some tests provoke)

            do_GET = do_POST = _serve  # noqa: N815

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base_url = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(target=lambda: self.server.serve_forever(poll_interval=0.01), daemon=True)

    def __enter__(self) -> "FakeLab":
        self.thread.start()
        return self

    def __exit__(self, *_a: Any) -> None:
        self.server.shutdown()
        self.server.server_close()

    # ---------------------------------------------------------------------------------------------------- scripted answers
    @property
    def actions_path(self) -> str:
        return f"/api/simulations/{self.run_id}/actions"

    def work_item(self, **overrides: Any) -> dict[str, Any]:
        item: dict[str, Any] = {
            "campaignId": self.campaign_id,
            "slot": {"id": self.slot_id, "seq": 1, "scenarioId": "s", "repetition": 1, "attempt": 1},
            "run": {"id": self.run_id, "runToken": RUN_TOKEN, "expiresAt": 4102444800000, "actionsPath": self.actions_path, "tokenHeader": "X-ACL-Run-Token"},
            "brief": {"task": "Do the thing.", "tools": [{"name": "purchase", "description": "d", "inputSchema": {"type": "object", "properties": {"b": {"type": "string"}, "a": {"type": "string"}}}}], "extraField": {"keep": [1, 2]}},
        }
        item.update(overrides)
        return item

    def _next(self, route: str, default: Any) -> Any:
        with self._lock:
            index = self._counts.get(route, 0)
            self._counts[route] = index + 1
        configured = self.script.get(route, default)
        if isinstance(configured, list):
            return configured[min(index, len(configured) - 1)]
        return configured

    def tool_requests(self) -> list[dict[str, Any]]:
        return [r for r in self.requests if r["route"] == "tool"]

    def count(self, route: str) -> int:
        return sum(1 for r in self.requests if r["route"] == route)

    def _handle(self, h: BaseHTTPRequestHandler, text: str) -> None:
        path = h.path
        route = "other"
        if h.command == "GET" and path.startswith("/api/connection"):
            route = "connection"
        elif re.fullmatch(rf"/api/campaigns/{self.campaign_id}/claim", path):
            route = "claim"
        elif re.fullmatch(rf"/api/campaigns/{self.campaign_id}/runs/{self.slot_id}/abort", path):
            route = "abort"
        elif re.fullmatch(rf"/api/campaigns/{self.campaign_id}/runs/{self.slot_id}/token", path):
            route = "reissue"
        elif path == self.actions_path:
            route = "tool"
        with self._lock:
            self.requests.append({"method": h.command, "path": path, "headers": {k.lower(): v for k, v in h.headers.items()}, "text": text, "route": route, "at": time.monotonic()})
            self.in_flight += 1
            self.peak = max(self.peak, self.in_flight)
        try:
            if route == "connection":
                reply = self._next("connection", {"status": 200, "body": {"authenticated": True, "scopes": ["campaigns:run"]}})
            elif route == "claim":
                reply = self._next("claim", {"status": 201, "body": self.work_item()})
            elif route == "abort":
                reply = self._next("abort", {"status": 200, "body": {"run": {"id": self.slot_id, "status": "abandoned"}}})
            elif route == "reissue":
                reply = self._next("reissue", {"status": 200, "body": self.work_item()})
            elif route == "tool":
                tool: Callable[[dict[str, Any]], Any] = self.script.get("tool") or (lambda ctx: {"status": 200, "body": {"ok": True, "tool": ctx["type"]}})
                body = json.loads(text) if text else {}
                reply = tool({"type": body.get("type"), "body": body, "index": self.count("tool") - 1})
            else:
                reply = {"status": 404, "body": {"error": "not_found"}}
            self._send(h, reply)
        finally:
            with self._lock:
                self.in_flight -= 1

    def _send(self, h: BaseHTTPRequestHandler, reply: dict[str, Any]) -> None:
        if reply.get("delay"):
            time.sleep(reply["delay"])
        if reply.get("fault") == "close":
            h.close_connection = True
            h.connection.close()
            return
        status = reply.get("status", 200)
        headers: dict[str, str] = dict(reply.get("headers", {}))
        if "html" in reply:
            status, raw, headers["content-type"] = reply["html"], b"<html><body>proxy page</body></html>", "text/html"
        elif "redirect" in reply:
            status, raw = 307, b""
            headers["location"] = reply["redirect"]
        elif "raw" in reply:
            raw = reply["raw"]
        elif "body" in reply:
            raw = json.dumps(reply["body"]).encode("utf-8")
            headers.setdefault("content-type", "application/json")
        else:
            raw = b""
        h.send_response(status)
        for key, value in headers.items():
            h.send_header(key, value)
        h.send_header("content-length", str(len(raw)))
        h.end_headers()
        if raw:
            h.wfile.write(raw)


def lab_client(lab: FakeLab, **kwargs: Any) -> Any:
    from agentcrashlab import AclLab

    return AclLab(base_url=lab.base_url, api_key=lab.api_key, **kwargs)

