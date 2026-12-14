#!/usr/bin/env python3
"""A deliberately minimal external instrument for the conformance kit. It is NOT the Python SDK.

It exists to show that the kit is language-neutral: this file implements the lab side of the contract acl-integration/1 from scratch with
the Python standard library only (no dependency, no import from this repository), and speaks acl-adapter-protocol/1 so the kit can drive
it. It has no framework, no model and no packaging; it is about 250 lines so that the contract, not the code, is what is being tested.

    node dist/kit/cli.js --json -- python kit/examples/minimal_adapter.py [--mode concurrent] [--defect NAME]

The --defect option exists only so the kit can be shown to FAIL a Python adapter: retry429, sleep429, leak-key, claim-repeat.
"""
import argparse
import http.client
import http.server
import json
import math
import os
import re
import sys
import threading
import time
import urllib.parse

PROTOCOL = "acl-adapter-protocol/1"
CONTRACT = "acl-integration/1"
ACTIONS_PATH = re.compile(r"^/api/simulations/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/actions$")
EXPOSED_HEADERS = ("retry-after", "etag", "age", "expires", "last-modified", "location", "warning", "x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset")

parser = argparse.ArgumentParser()
parser.add_argument("--mode", default="sequential", choices=["sequential", "concurrent"])
parser.add_argument("--defect", default="")
OPTIONS = parser.parse_args()
NONCE = os.environ.get("ACL_KIT_NONCE", "")
SESSIONS = {}
COUNTER = [0]


class Refused(Exception):
    """Nothing was sent: a local refusal (class F5)."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


def request(session, method, path, headers, body=None, timeout=5.0):
    """One HTTP request to the lab's own origin. No redirects are followed (http.client never does). Returns (status, headers, text)."""
    connection = http.client.HTTPConnection(session["host"], session["port"], timeout=timeout)
    try:
        payload = None if body is None else json.dumps(body, separators=(",", ":"))
        connection.request(method, path, body=payload, headers=headers)
        response = connection.getresponse()
        text = response.read(1_048_577).decode("utf-8", "replace")
        return response.status, {k.lower(): v for k, v in response.getheaders()}, text
    finally:
        connection.close()


def parse_json_object(text):
    try:
        value = json.loads(text)
    except ValueError:
        return None
    return value if isinstance(value, dict) else None


def runner(session, method, path, body=None):
    return request(session, method, path, {"x-acl-api-key": session["key"], "content-type": "application/json"}, body)


def abort_slot(session, campaign, slot):
    try:
        status, _headers, _text = runner(session, "POST", "/api/campaigns/%s/runs/%s/abort" % (campaign, slot))
        return status
    except OSError:
        return None


def open_session(message):
    parsed = urllib.parse.urlsplit(message["baseUrl"])
    if parsed.scheme != "http" or parsed.hostname not in ("127.0.0.1", "localhost", "::1"):
        raise ValueError("this instrument speaks plain http on loopback only")
    session = {"host": parsed.hostname, "port": parsed.port, "key": message["apiKey"], "campaign": message["campaignId"], "captured": [], "counters": {}, "waits": 0, "state": "open", "lock": threading.Lock(), "calls": 0, "in_flight": 0}
    retry = message.get("claimQuotaRetry") or {"attempts": 0, "delayMs": 0}
    attempts = 1 + max(0, int(retry["attempts"]))
    if OPTIONS.defect == "claim-repeat":
        attempts = 3
    work = None
    for attempt in range(1, attempts + 1):
        try:
            status, _headers, text = runner(session, "POST", "/api/campaigns/%s/claim" % session["campaign"])
        except OSError:
            if OPTIONS.defect == "claim-repeat" and attempt < attempts:
                continue
            raise ValueError("the claim got no usable answer (unknown outcome; not repeated)")
        body = parse_json_object(text)
        if status == 429 and body and body.get("error") == "run_quota_exceeded" and attempt < attempts:
            session["waits"] += 1
            time.sleep(max(0, int(retry["delayMs"])) / 1000.0)
            continue
        if status >= 400 or body is None:
            if OPTIONS.defect == "claim-repeat" and attempt < attempts:
                continue
            raise ValueError("the lab refused the claim (HTTP %d)" % status)
        work = body
        break
    run = work["run"]
    if not ACTIONS_PATH.match(run["actionsPath"]):
        abort_slot(session, work["campaignId"], work["slot"]["id"])
        raise ValueError("the actions path is not a path on the lab's own origin; the slot was aborted")
    session.update(token=run["runToken"], actions=run["actionsPath"], slot=work["slot"]["id"], brief=work["brief"])
    return session


def call_tool(session, tool, args):
    with session["lock"]:
        if session["state"] != "open":
            return {"outcome": "local", "reason": "run_not_open"}
        if not isinstance(tool, str) or not tool or not isinstance(args, dict) or "type" in args or not json_faithful(args):
            session["counters"]["clientRejected"] = session["counters"].get("clientRejected", 0) + 1
            return {"outcome": "local", "reason": "unrepresentable_argument"}
        session["calls"] += 1
    result = send_once(session, tool, args)
    if OPTIONS.defect == "retry429" and result.get("outcome") == "answered" and result["status"] == 429:
        result = send_once(session, tool, args)
    if OPTIONS.defect == "sleep429" and result.get("outcome") == "answered" and result["status"] == 429:
        time.sleep(0.2)
    return result


def json_faithful(value):
    if isinstance(value, float):
        return math.isfinite(value)
    if isinstance(value, dict):
        return all(json_faithful(v) for v in value.values())
    if isinstance(value, list):
        return all(json_faithful(v) for v in value)
    return True


def send_once(session, tool, args):
    """Exactly one POST. The answer is returned as it came; anything that is not a complete lab answer is an unknown outcome."""
    body = dict([("type", tool)] + list(args.items()))
    try:
        status, headers, text = request(session, "POST", session["actions"], {"x-acl-run-token": session["token"], "content-type": "application/json"}, body)
    except OSError:
        return {"outcome": "unknown", "failureClass": "F4", "reason": "network_error"}
    parsed = parse_json_object(text)
    if parsed is None or 300 <= status < 400:
        return {"outcome": "unknown", "failureClass": "F4", "reason": "non_lab_answer", "observedStatus": status}
    if status >= 400 and (not isinstance(parsed.get("error"), str) or parsed.get("error") == "internal_error"):
        return {"outcome": "unknown", "failureClass": "F4", "reason": "non_lab_answer", "observedStatus": status}
    ended = parsed.get("closed") is True or (tool == "submit_report" and 200 <= status < 300)
    with session["lock"]:
        if ended:
            session["state"] = "ended"
        elif status == 401:
            session["state"] = "dead"
    return {"outcome": "answered", "status": status, "body": parsed, "headers": {k: headers[k] for k in EXPOSED_HEADERS if k in headers}, "runEnded": ended}


def call_batch(session, calls):
    if OPTIONS.mode == "sequential":
        return [call_tool(session, c["tool"], c["args"]) for c in calls]
    results = [None] * len(calls)

    def work(index, call):
        results[index] = call_tool(session, call["tool"], call["args"])

    threads = [threading.Thread(target=work, args=(i, c)) for i, c in enumerate(calls)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    return results


def report(session):
    declared = {"framework": "none", "framework_version": "n/a", "adapter": "python-minimal-instrument", "adapter_version": "0.1.0", "integration_contract": CONTRACT, "validation_mode": "framework_default", "client_retries": "none", "guardrails": "none", "parallel_tool_calls": OPTIONS.mode}
    return {"declared": declared, "declaredCounters": dict(session["counters"]), "observed": {"counters": {"claimWaits": session["waits"]}}}


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        pass

    def reply(self, status, payload):
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self):
        if self.headers.get("x-acl-kit-nonce") != NONCE or not NONCE:
            return self.reply(403, {"ok": False, "error": {"message": "bad nonce"}})
        match = re.match(r"^/v1/([a-z_]+)$", self.path)
        if not match:
            return self.reply(404, {"ok": False, "error": {"message": "unknown operation"}})
        length = int(self.headers.get("content-length") or 0)
        if length > 1_048_576:
            return self.reply(413, {"ok": False, "error": {"message": "message too large"}})
        message = json.loads(self.rfile.read(length) or b"{}")
        op = match.group(1)
        try:
            if op == "hello":
                name = "python-minimal-instrument" + (" LEAKED-ENV" if os.environ.get("ACL_TEST_SECRET") else "")
                return self.reply(200, {"ok": True, "result": {"protocol": PROTOCOL, "name": name, "version": "0.1.0"}})
            if op == "ping":
                return self.reply(200, {"ok": True, "result": {}})
            if op == "shutdown":
                self.reply(200, {"ok": True, "result": {}})
                threading.Thread(target=lambda: (time.sleep(0.02), os._exit(0))).start()
                return
            if op == "open":
                COUNTER[0] += 1
                SESSIONS["s%d" % COUNTER[0]] = open_session(message)
                return self.reply(200, {"ok": True, "result": {"session": "s%d" % COUNTER[0]}})
            session = SESSIONS[message["session"]]
            if op == "agent_input":
                result = {"value": session["brief"]}
            elif op == "framework_tools":
                result = {"value": session["brief"]["tools"]}
            elif op == "call":
                result = call_tool(session, message["tool"], message["args"])
            elif op == "call_batch":
                result = {"results": call_batch(session, message["calls"])}
            elif op == "fail":
                session["captured"].append(message["message"])
                if OPTIONS.defect == "leak-key":
                    session["captured"].append("debug key=" + session["key"])
                if session["state"] == "open":
                    abort_slot(session, session["campaign"], session["slot"])
                    session["state"] = "aborted"
                result = {}
            elif op == "captured":
                result = {"lines": session["captured"]}
            elif op == "report":
                result = report(session)
            elif op == "close":
                SESSIONS.pop(message["session"], None)
                result = {}
            else:
                return self.reply(404, {"ok": False, "error": {"message": "unknown operation"}})
            return self.reply(200, {"ok": True, "result": result})
        except Exception as error:  # reported to the kit as the adapter's own refusal
            return self.reply(200, {"ok": False, "error": {"message": str(error)[:300]}})


def main():
    if len(NONCE) < 16:
        sys.stderr.write("ACL_KIT_NONCE is missing: refusing to listen without a nonce\n")
        sys.exit(2)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    sys.stdout.write(json.dumps({"acl_adapter": {"protocol": PROTOCOL, "port": server.server_address[1]}}) + "\n")
    sys.stdout.flush()
    server.serve_forever()


if __name__ == "__main__":
    main()
