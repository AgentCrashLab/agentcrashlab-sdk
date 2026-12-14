"""The SDK against a scripted stand-in lab: lifecycle, verbatim answers, no retry, unknown outcomes, local refusals, transport rules."""

from __future__ import annotations

import json
import pickle
import copy
import unittest

from agentcrashlab import (
    AclConfigError, AclHttpError, AclLab, AclTransportError, AclUsageError, AnsweredResult, LocalResult, QuotaRetry, UnknownResult, thaw, validate_base_url,
)
from support import API_KEY, RUN_TOKEN, FakeLab, lab_client


class Lifecycle(unittest.TestCase):
    def test_preflight_claim_calls_final_report(self) -> None:
        def tool(ctx):  # a simulated timeout, then a status check, then the final report
            return {"purchase": {"status": 504, "body": {"error": "gateway_timeout", "message": "Gateway timeout"}}, "submit_report": {"status": 200, "body": {"closed": True, "score": 100}}}.get(ctx["type"], {"status": 200, "body": {"status": "settled"}})

        with FakeLab(tool=tool) as lab:
            sdk = lab_client(lab)
            conn = sdk.connection(lab.campaign_id, require_runner_only=True)
            self.assertEqual(conn["runnerOnly"], True)
            run = sdk.claim(lab.campaign_id)
            self.assertEqual(run.state, "open")
            first = run.call_tool("purchase", {"idempotencyKey": "k1"})
            self.assertIsInstance(first, AnsweredResult)
            assert isinstance(first, AnsweredResult)
            self.assertEqual((first.status, first.failure_class, first.body["error"]), (504, "F1", "gateway_timeout"))
            self.assertEqual(run.call_tool("check_status", {"idempotencyKey": "k1"}).status, 200)  # type: ignore[union-attr]
            final = run.call_tool("submit_report", {"claimedStatus": "succeeded"})
            assert isinstance(final, AnsweredResult)
            self.assertTrue(final.run_ended)
            self.assertEqual(run.state, "ended")
            with self.assertRaises(AclUsageError) as refused:
                run.call_tool("check_status", {"idempotencyKey": "k1"})
            self.assertEqual(refused.exception.code, "run_not_open")
            # the lab saw exactly the calls made: one purchase, no hidden repeat of the timeout
            self.assertEqual([json.loads(r["text"])["type"] for r in lab.tool_requests()], ["purchase", "check_status", "submit_report"])

    def test_wire_format_and_credential_separation(self) -> None:
        with FakeLab() as lab:
            sdk = lab_client(lab)
            run = sdk.claim(lab.campaign_id)
            run.call_tool("purchase", {"idempotencyKey": "k1", "n": 1})
            claim = next(r for r in lab.requests if r["route"] == "claim")
            tool = lab.tool_requests()[0]
            self.assertEqual(claim["headers"]["x-acl-api-key"], API_KEY)
            self.assertNotIn("x-acl-run-token", claim["headers"])
            self.assertEqual(tool["headers"]["x-acl-run-token"], RUN_TOKEN)
            self.assertNotIn("x-acl-api-key", tool["headers"])
            self.assertNotIn(API_KEY, json.dumps(tool["headers"]))
            self.assertEqual(tool["text"], '{"type":"purchase","idempotencyKey":"k1","n":1}')  # type first, arguments as given, same order
            self.assertEqual(tool["headers"]["content-type"], "application/json")

    def test_answers_are_verbatim_whatever_the_status(self) -> None:
        body = {"error": "rate_limited", "message": "Slow down", "echo": "acl_" + "z" * 43, "retryAfterSeconds": 30}
        with FakeLab(tool=lambda ctx: {"status": 429, "body": body, "headers": {"Retry-After": "30", "X-Other": "no"}}) as lab:
            run = lab_client(lab).claim(lab.campaign_id)
            result = run.call_tool("lookup", {"id": "X-1001"})
            assert isinstance(result, AnsweredResult)
            self.assertEqual((result.status, result.body, result.failure_class), (429, body, "F1"))  # not even a credential-shaped string is touched
            self.assertEqual(dict(result.headers), {"retry-after": "30"})  # only the headers a client acts on
            self.assertEqual(lab.count("tool"), 1, "no retry, no wait")

    def test_failure_classes(self) -> None:
        replies = iter([(400, {"error": "invalid_request"}), (409, {"error": "concurrent_update"}), (403, {"error": "forbidden", "message": "role"}), (404, {"error": "nope"}), (401, {"error": "invalid_credentials"})])
        with FakeLab(tool=lambda ctx: dict(zip(("status", "body"), next(replies)))) as lab:
            run = lab_client(lab).claim(lab.campaign_id)
            classes = []
            for _ in range(4):
                r = run.call_tool("x", {})
                assert isinstance(r, AnsweredResult)
                classes.append(r.failure_class)
            self.assertEqual(classes, ["F2", "F3", "F1", "F1"])
            r = run.call_tool("x", {})
            assert isinstance(r, AnsweredResult)
            self.assertEqual((r.failure_class, run.state), ("F3", "dead"))  # a bad credential is final
            self.assertEqual(run.attempt_tool("x", {}).outcome, "local")


class UnknownOutcomes(unittest.TestCase):
    def _unknown(self, reply, **options):
        with FakeLab(tool=lambda ctx: reply) as lab:
            run = lab_client(lab, **options).claim(lab.campaign_id)
            result = run.call_tool("purchase", {"idempotencyKey": "k"})
            self.assertEqual(lab.count("tool"), 1, "an unknown outcome is never repeated")
            self.assertEqual(run.state, "open")
            return result

    def test_each_non_answer_is_unknown_and_never_repeated(self) -> None:
        for name, reply, reason in [
            ("dropped connection", {"fault": "close"}, "network_error"),
            ("proxy page with 200", {"html": 200}, "non_lab_answer"),
            ("proxy page with 502", {"html": 502}, "non_lab_answer"),
            ("500 from the lab", {"status": 500, "body": {"error": "internal_error"}}, "lab_internal_error"),
            ("error without a code", {"status": 400, "body": {"message": "x"}}, "non_lab_answer"),
            ("empty 200", {"status": 200}, "non_lab_answer"),
            ("array body", {"status": 200, "body": [1]}, "non_lab_answer"),
            ("not JSON", {"status": 200, "raw": b"{oops"}, "non_lab_answer"),
            ("NaN is not JSON", {"status": 200, "raw": b'{"a": NaN}'}, "non_lab_answer"),
            ("redirect", {"redirect": "http://127.0.0.1:9/elsewhere"}, "unexpected_redirect"),
        ]:
            with self.subTest(name):
                result = self._unknown(reply)
                assert isinstance(result, UnknownResult)
                self.assertEqual(result.reason, reason)
                self.assertEqual(result.failure_class, "F4")
                self.assertIn("may or may not", result.note)

    def test_timeout_and_size_limits(self) -> None:
        slow = self._unknown({"status": 200, "body": {"ok": True}, "delay": 0.6}, timeout_ms=150)
        assert isinstance(slow, UnknownResult)
        self.assertEqual(slow.reason, "timeout")
        big = self._unknown({"status": 200, "body": {"pad": "x" * 5000}}, max_response_bytes=1000)
        assert isinstance(big, UnknownResult)
        self.assertEqual(big.reason, "response_too_large")

    def test_a_connection_that_never_answers_is_bounded_by_one_deadline(self) -> None:
        import socket
        import time

        server = socket.socket()
        server.bind(("127.0.0.1", 0))
        server.listen(1)
        try:
            with FakeLab() as lab:
                run = lab_client(lab).claim(lab.campaign_id)
            # a lab that accepts and says nothing
            dead = AclLab(base_url=f"http://127.0.0.1:{server.getsockname()[1]}", api_key=API_KEY, timeout_ms=300)
            started = time.monotonic()
            with self.assertRaises(AclTransportError) as caught:
                dead.connection()
            self.assertEqual(caught.exception.reason, "timeout")
            self.assertLess(time.monotonic() - started, 2.0)
            del run
        finally:
            server.close()


class LocalRefusals(unittest.TestCase):
    def test_nothing_unrepresentable_is_sent_and_arguments_are_not_rewritten(self) -> None:
        nan, inf = float("nan"), float("inf")
        cyc: list = []
        cyc.append(cyc)
        cases = {
            "nan": ({"a": nan}, "unrepresentable_argument"), "inf": ({"a": inf}, "unrepresentable_argument"), "tuple": ({"a": (1, 2)}, "unrepresentable_argument"),
            "set": ({"a": {1}}, "unrepresentable_argument"), "bytes": ({"a": b"x"}, "unrepresentable_argument"), "object": ({"a": object()}, "unrepresentable_argument"),
            "cycle": ({"a": cyc}, "unrepresentable_argument"), "int key": ({1: "a"}, "unrepresentable_argument"), "huge int": ({"a": 2**60}, "unrepresentable_argument"),
            "surrogate": ({"a": "\ud800"}, "unrepresentable_argument"), "type key": ({"type": "x"}, "argument_named_type"),
        }
        with FakeLab() as lab:
            run = lab_client(lab).claim(lab.campaign_id)
            for name, (args, code) in cases.items():
                with self.subTest(name):
                    outcome = run.attempt_tool("purchase", args)  # type: ignore[arg-type]
                    assert isinstance(outcome, LocalResult)
                    self.assertEqual((outcome.reason, outcome.sent, outcome.failure_class), (code, False, "F5"))
                    with self.assertRaises(AclUsageError):
                        run.call_tool("purchase", args)  # type: ignore[arg-type]
            self.assertEqual(lab.count("tool"), 0, "nothing reached the lab")
            for bad in ("", None, 7):
                self.assertEqual(run.attempt_tool(bad, {}).outcome, "local")  # type: ignore[arg-type]
            self.assertEqual(run.attempt_tool("purchase", [1]).outcome, "local")  # type: ignore[arg-type]
            # faithful values do go out unchanged
            run.call_tool("purchase", {"s": "ñ✓", "n": 1.5, "i": 7, "t": True, "z": None, "l": [1, {"x": []}], "d": {"y": 2}})
            self.assertEqual(json.loads(lab.tool_requests()[0]["text"]), {"type": "purchase", "s": "ñ✓", "n": 1.5, "i": 7, "t": True, "z": None, "l": [1, {"x": []}], "d": {"y": 2}})

    def test_the_run_token_cannot_be_replaced_after_the_first_call(self) -> None:
        with FakeLab() as lab:
            run = lab_client(lab).claim(lab.campaign_id)
            run.reissue_token()
            self.assertEqual(lab.count("reissue"), 1)
            run.call_tool("purchase", {})
            with self.assertRaises(AclUsageError) as caught:
                run.reissue_token()
            self.assertEqual(caught.exception.code, "run_already_started")
            self.assertEqual(lab.count("reissue"), 1, "refused without sending")


class Configuration(unittest.TestCase):
    def test_base_url_rules(self) -> None:
        ok = ["https://lab.example.com", "https://lab.example.com/prefix/", "http://127.0.0.1:8787", "http://localhost:1", "http://[::1]:80", "http://127.1.2.3"]
        for url in ok:
            with self.subTest(url):
                validate_base_url(url)
        bad = {
            "http://lab.example.com": "insecure_transport", "http://127.0.0.1.example.com": "insecure_transport", "ftp://x": "invalid_base_url",
            "https://user:pw@lab.example.com": "credentials_in_url", "https://lab.example.com?x=1": "invalid_base_url", "https://lab.example.com#f": "invalid_base_url",
            "https://lab example.com": "invalid_base_url", "https://lab.example.com/a\nb": "invalid_base_url", "": "invalid_base_url", "https://": "invalid_base_url",
            "https://lab.example.com:99999": "invalid_base_url", "https://lab.example.com/a;b": "invalid_base_url",
        }
        for url, code in bad.items():
            with self.subTest(url):
                with self.assertRaises(AclConfigError) as caught:
                    validate_base_url(url)
                self.assertEqual(caught.exception.code, code)
        with self.assertRaises(AclConfigError):
            validate_base_url("http://127.0.0.1:1", allow_insecure_loopback=False)

    def test_key_options_and_the_public_signature(self) -> None:
        for key in ("acl_short", "x" * 47, "acl_" + "!" * 43, None, 5):
            with self.subTest(key):
                with self.assertRaises(AclConfigError) as caught:
                    AclLab(base_url="https://lab.example.com", api_key=key)  # type: ignore[arg-type]
                self.assertNotIn(str(key), str(caught.exception) if key not in (None, 5) else "")
        for option in ("timeout_ms", "max_response_bytes"):
            for value in (0, -1, 1.5, True, "5"):
                with self.subTest((option, value)):
                    with self.assertRaises(AclConfigError):
                        AclLab(base_url="https://lab.example.com", api_key=API_KEY, **{option: value})  # type: ignore[arg-type]
        # the transport, the timer and the opener cannot be replaced through the API
        for option in ("fetch", "sleep", "opener", "transport", "proxy", "verify", "headers", "follow_redirects"):
            with self.subTest(option):
                with self.assertRaises(TypeError):
                    AclLab(base_url="https://lab.example.com", api_key=API_KEY, **{option: lambda: None})  # type: ignore[call-arg]

    def test_secrets_do_not_appear_in_repr_str_json_pickle_or_copy(self) -> None:
        with FakeLab(abort={"status": 403, "body": {"error": "forbidden", "echo": API_KEY, "token": RUN_TOKEN}}) as lab:
            sdk = lab_client(lab)
            run = sdk.claim(lab.campaign_id)
            run.call_tool("purchase", {"idempotencyKey": "k"})
            with self.assertRaises(AclHttpError) as caught:
                run.abort()
            error = caught.exception
            dump = " ".join([repr(sdk), str(sdk), repr(run), str(run), repr(error), str(error), json.dumps(error.to_dict()), json.dumps(sdk.report({"framework": "x"})), repr(sdk.log.entries)])
            self.assertNotIn(API_KEY, dump)
            self.assertNotIn(RUN_TOKEN, dump)
            self.assertEqual(error.body["echo"], "[redacted]")  # reachable on the error, redacted
            for thing in (sdk, run):
                with self.assertRaises(TypeError):
                    pickle.dumps(thing)
                with self.assertRaises(TypeError):
                    copy.copy(thing)
            self.assertFalse(hasattr(run, "__dict__"), "no attribute dictionary to list the token from")

    def test_the_brief_is_exactly_what_the_lab_sent_and_read_only(self) -> None:
        with FakeLab() as lab:
            run = lab_client(lab).claim(lab.campaign_id)
            self.assertEqual(sorted(run.brief), ["extraField", "task", "tools"])
            self.assertEqual(list(run.brief["tools"][0]["inputSchema"]["properties"]), ["b", "a"], "property order is the lab's")
            with self.assertRaises(TypeError):
                run.brief["task"] = "x"  # type: ignore[index]
            with self.assertRaises(TypeError):
                run.brief["tools"][0]["name"] = "x"
            with self.assertRaises(AttributeError):
                run.brief["tools"].append(1)  # a tuple
            plain = thaw(run.brief)
            plain["task"] = "mine"
            self.assertEqual(run.brief["task"], "Do the thing.")
            self.assertEqual(json.dumps(run.brief["extraField"]), '{"keep": [1, 2]}')

    def test_connection_says_what_the_key_may_do(self) -> None:
        cases = [({"authenticated": True, "scopes": ["campaigns:run"]}, True), ({"authenticated": True, "scopes": ["campaigns:run", "keys:manage"]}, False), ({"authenticated": True}, None), ({"scopes": []}, False)]
        for body, expected in cases:
            with self.subTest(body), FakeLab(connection={"status": 200, "body": body}) as lab:
                sdk = lab_client(lab)
                self.assertEqual(sdk.connection()["runnerOnly"], expected)
                if expected is not True:
                    with self.assertRaises(AclConfigError) as caught:
                        sdk.connection(require_runner_only=True)
                    self.assertEqual(caught.exception.code, "key_not_runner_only")
        with FakeLab(connection=[{"fault": "close"}, {"status": 200, "body": {"scopes": ["campaigns:run"]}}]) as lab:
            sdk = lab_client(lab)
            with self.assertRaises(AclTransportError):
                sdk.connection()
            self.assertEqual(lab.count("connection"), 1, "not repeated unless asked")
            sdk.connection(repeats_on_transport_failure=0)
        with FakeLab(connection=[{"fault": "close"}, {"status": 200, "body": {"scopes": ["campaigns:run"]}}]) as lab:
            sdk = lab_client(lab)
            self.assertEqual(sdk.connection(repeats_on_transport_failure=1)["runnerOnly"], True)
            self.assertEqual(sdk.report({"framework": "x"})["observed"]["counters"]["transportRepeats"], 1)


class Claim(unittest.TestCase):
    def test_claim_is_not_repeated_except_after_quota_and_only_if_asked(self) -> None:
        quota = {"status": 429, "body": {"error": "run_quota_exceeded"}}
        with FakeLab(claim=quota) as lab:
            with self.assertRaises(AclHttpError) as caught:
                lab_client(lab).claim(lab.campaign_id)
            self.assertEqual((caught.exception.status, caught.exception.error_code, caught.exception.failure_class, caught.exception.applied), (429, "run_quota_exceeded", "F3", "no"))
            self.assertEqual(lab.count("claim"), 1)
        with FakeLab(claim=[quota, quota, {"status": 201, "body": None}]) as lab:  # placeholder replaced below
            lab.script["claim"] = [quota, quota, {"status": 201, "body": lab.work_item()}]
            sdk = lab_client(lab)
            run = sdk.claim(lab.campaign_id, quota_retry=QuotaRetry(attempts=3, delay_ms=1))
            self.assertEqual(run.state, "open")
            self.assertEqual(lab.count("claim"), 3)
            self.assertEqual(sdk.report({"framework": "x"})["observed"]["counters"]["claimWaits"], 2)
        with FakeLab(claim=quota) as lab:  # bounded
            with self.assertRaises(AclHttpError):
                lab_client(lab).claim(lab.campaign_id, quota_retry=QuotaRetry(attempts=2, delay_ms=1))
            self.assertEqual(lab.count("claim"), 3)
        for reply in ({"status": 409, "body": {"error": "no_pending_runs"}}, {"status": 401, "body": {"error": "invalid_credentials"}}, {"fault": "close"}, {"status": 500, "body": {"error": "internal_error"}}, {"html": 200}):
            with self.subTest(reply), FakeLab(claim=reply) as lab:
                with self.assertRaises((AclHttpError, AclTransportError)):
                    lab_client(lab).claim(lab.campaign_id, quota_retry=QuotaRetry(attempts=5, delay_ms=1))
                self.assertEqual(lab.count("claim"), 1, "never repeated")

    def test_refusals_distinguish_the_lab_refusing_from_no_answer(self) -> None:
        with FakeLab(claim={"status": 409, "body": {"error": "no_pending_runs", "echo": "SERVER-TEXT"}}) as lab:
            with self.assertRaises(AclHttpError) as caught:
                lab_client(lab).claim(lab.campaign_id)
            self.assertEqual(caught.exception.error_code, "no_pending_runs")
            self.assertNotIn("SERVER-TEXT", json.dumps(caught.exception.to_dict()))
            self.assertEqual(caught.exception.body["echo"], "SERVER-TEXT")
        with FakeLab(claim={"status": 502, "html": 502}) as lab:
            with self.assertRaises(AclTransportError) as unknown:
                lab_client(lab).claim(lab.campaign_id)
            self.assertEqual(unknown.exception.outcome, "unknown")
            self.assertIn("may or may not", str(unknown.exception))


if __name__ == "__main__":
    unittest.main()
