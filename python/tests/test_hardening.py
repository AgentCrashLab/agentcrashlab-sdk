"""The properties the JavaScript SDK's audits asked for, present in the Python SDK from the start: H-2 batches, M-3 per-run parallelism, M-4
unusable claims, M-5 and N-1 honest aborts, redirects and origins, credential handling, the local report."""

from __future__ import annotations

import json
import threading
import time
import unittest

from agentcrashlab import (
    AclClaimError, AclConfigError, AclHttpError, AclTransportError, AclUsageError, AnsweredResult, LocalResult, ToolCall, UnknownResult,
)
from support import API_KEY, RUN_TOKEN, FakeLab, lab_client

DECLARED = {"framework": "none", "framework_version": "n/a", "adapter": "t", "adapter_version": "1", "integration_contract": "acl-integration/1",
            "validation_mode": "framework_default", "client_retries": "none", "guardrails": "none", "parallel_tool_calls": "sequential"}


def mixed_lab() -> FakeLab:
    def tool(ctx):
        kind = ctx["type"]
        if kind == "limit":
            return {"status": 429, "body": {"error": "rate_limited"}, "headers": {"Retry-After": "5"}, "delay": 0.05}
        if kind == "drop":
            return {"fault": "close", "delay": 0.05}
        if kind == "proxy":
            return {"html": 502, "delay": 0.05}
        if kind == "submit_report":
            return {"status": 200, "body": {"ok": True, "closed": True}, "delay": 0.05}
        return {"status": 200, "body": {"ok": True, "tool": kind, "n": ctx["body"].get("n")}, "delay": 0.05}

    return FakeLab(tool=tool)


CALLS = [("ok", {"n": 0}), ("limit", {}), ("ok", {"n": float("nan")}), ("drop", {}), ("proxy", {}), ("ok", {"bad": (1,)}), ("submit_report", {}), ("ok", {"n": 7})]


class Batches(unittest.TestCase):
    def check(self, mode: str) -> None:
        with mixed_lab() as lab:
            sdk = lab_client(lab)
            run = sdk.claim(lab.campaign_id)
            items = run.call_tools([ToolCall(t, a) for t, a in CALLS], mode)  # type: ignore[arg-type]
            self.assertEqual([i.index for i in items], list(range(len(CALLS))), "one item per call, in emission order")
            self.assertEqual([i.tool for i in items], [t for t, _ in CALLS])
            outcomes = [i.result.outcome for i in items]
            self.assertEqual(outcomes[:7], ["answered", "answered", "local", "unknown", "unknown", "local", "answered"])
            first = items[1].result
            assert isinstance(first, AnsweredResult)
            self.assertEqual((first.status, first.headers["retry-after"], first.body), (429, "5", {"error": "rate_limited"}))
            drop, proxy = items[3].result, items[4].result
            assert isinstance(drop, UnknownResult) and isinstance(proxy, UnknownResult)
            self.assertEqual((drop.reason, proxy.reason, proxy.observed_status), ("network_error", "non_lab_answer", 502))
            sent = [json.loads(r["text"])["type"] for r in lab.tool_requests()]
            for kind in ("limit", "drop", "proxy"):
                self.assertEqual(sent.count(kind), 1, f"{kind} was not repeated")
            self.assertNotIn("nan", " ".join(r["text"].lower() for r in lab.tool_requests()))
            if mode == "sequential":
                self.assertEqual(lab.peak, 1, "never overlapped")
                self.assertEqual(outcomes[7], "local", "a call after the run ended is refused, not sent")
                self.assertEqual(sent, ["ok", "limit", "drop", "proxy", "submit_report"])
            else:
                self.assertGreater(lab.peak, 1, "really concurrent")
                self.assertEqual(sorted(sent), sorted(["ok", "limit", "drop", "proxy", "submit_report", "ok"]))
            report = sdk.report({**DECLARED, "parallel_tool_calls": mode})
            self.assertEqual(report["observed"]["parallelism"]["observed"], mode)
            self.assertEqual(report["observed"]["parallelism"]["perRun"][0]["declaredModes"], [mode])
            self.assertEqual(report["observed"]["counters"]["refusedLocally"], outcomes.count("local"))
            self.assertEqual(report["observed"]["counters"]["unknownOutcomes"], 2)

    def test_sequential(self) -> None:
        self.check("sequential")

    def test_concurrent(self) -> None:
        self.check("concurrent")

    def test_association_survives_answers_that_arrive_out_of_order(self) -> None:
        delays = {0: 0.25, 1: 0.01, 2: 0.15, 3: 0.05}
        with FakeLab(tool=lambda ctx: {"status": 200, "body": {"echo": ctx["body"]["n"]}, "delay": delays[ctx["body"]["n"]]}) as lab:
            run = lab_client(lab).claim(lab.campaign_id)
            items = run.call_tools([{"tool": "t", "args": {"n": n}} for n in range(4)], "concurrent")
            self.assertEqual([(i.index, i.result.body["echo"]) for i in items], [(0, 0), (1, 1), (2, 2), (3, 3)])  # type: ignore[union-attr]

    def test_a_mode_is_required_and_malformed_calls_become_values(self) -> None:
        with FakeLab() as lab:
            run = lab_client(lab).claim(lab.campaign_id)
            for mode in (None, "parallel", "auto"):
                with self.assertRaises(AclUsageError) as caught:
                    run.call_tools([("x", {})], mode)  # type: ignore[arg-type]
                self.assertEqual(caught.exception.code, "mode_required")
            with self.assertRaises(AclUsageError):
                run.call_tools("not a list", "sequential")  # type: ignore[arg-type]
            items = run.call_tools([None, 5, ("x",), {"args": {}}, ("ok", {})], "concurrent")  # type: ignore[list-item]
            self.assertEqual([i.result.outcome for i in items], ["local", "local", "local", "local", "answered"])
            self.assertEqual(lab.count("tool"), 1)
            self.assertEqual(run.call_tools([], "sequential"), [])


class Parallelism(unittest.TestCase):
    def test_two_sequential_runs_that_overlap_in_time_are_still_sequential(self) -> None:
        with FakeLab(tool=lambda ctx: {"status": 200, "body": {"ok": 1}, "delay": 0.08}) as lab:
            sdk = lab_client(lab)
            first = sdk.claim(lab.campaign_id)
            second = sdk.adopt(lab.work_item())
            threads = [threading.Thread(target=run.call_tools, args=([("ok", {}), ("ok", {})], "sequential")) for run in (first, second)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
            self.assertGreater(lab.peak, 1, "the two runs did overlap at the lab")
            parallelism = sdk.report(DECLARED)["observed"]["parallelism"]
            self.assertEqual((parallelism["observed"], parallelism["peakInFlight"]), ("sequential", 1))
            self.assertEqual([r["observed"] for r in parallelism["perRun"]], ["sequential", "sequential"])

    def test_each_run_is_measured_on_its_own(self) -> None:
        with FakeLab(tool=lambda ctx: {"status": 200, "body": {"ok": 1}, "delay": 0.05}) as lab:
            sdk = lab_client(lab)
            seq, conc = sdk.claim(lab.campaign_id), sdk.adopt(lab.work_item())
            seq.call_tools([("ok", {}), ("ok", {})], "sequential")
            conc.call_tools([("ok", {}), ("ok", {}), ("ok", {})], "concurrent")
            p = sdk.report(DECLARED)["observed"]["parallelism"]
            self.assertEqual([(r["observed"], r["declaredModes"]) for r in p["perRun"]], [("sequential", ["sequential"]), ("concurrent", ["concurrent"])])
            self.assertEqual(p["observed"], "concurrent")


class UnusableClaim(unittest.TestCase):
    def case(self, work_mut, abort_reply, expected_cleanup, reason):
        with FakeLab() as lab:
            work = lab.work_item()
            work_mut(work)
            lab.script["claim"] = {"status": 201, "body": work}
            if abort_reply is not None:
                lab.script["abort"] = abort_reply
            sdk = lab_client(lab)
            with self.assertRaises(AclClaimError) as caught:
                sdk.claim(lab.campaign_id)
            error = caught.exception
            self.assertTrue(error.claim_confirmed)
            self.assertNotIsInstance(error, AclTransportError, "not an unknown outcome: the claim happened")
            self.assertEqual(error.reason, reason)
            self.assertEqual(error.cleanup["result"], expected_cleanup)
            self.assertNotIn("may or may not have been processed", str(error))
            self.assertLessEqual(lab.count("abort"), 1)
            self.assertEqual(lab.count("claim"), 1, "never claimed again")
            if expected_cleanup != "not_possible":
                self.assertEqual(lab.count("abort"), 1)
                self.assertEqual(next(r for r in lab.requests if r["route"] == "abort")["headers"]["x-acl-api-key"], API_KEY)
            return error

    def test_causes_and_cleanup_results(self) -> None:
        self.case(lambda w: w["run"].pop("actionsPath"), None, "closed", "invalid_actions_path")
        self.case(lambda w: w["run"].update(actionsPath="http://evil.example/x"), None, "closed", "invalid_actions_path")
        self.case(lambda w: w["run"].update(actionsPath="/api/simulations/x/actions"), None, "closed", "invalid_actions_path")
        self.case(lambda w: w["run"].update(runToken="short"), None, "closed", "invalid_run_token")
        self.case(lambda w: w["brief"].update(tools="none"), None, "closed", "malformed_brief")
        self.case(lambda w: w["run"].update(actionsPath="/other"), {"status": 409, "body": {"error": "run_not_open"}}, "already_closed", "invalid_actions_path")
        self.case(lambda w: w["run"].update(actionsPath="/other"), {"status": 403, "body": {"error": "forbidden"}}, "failed", "invalid_actions_path")
        self.case(lambda w: w["run"].update(actionsPath="/other"), {"status": 500, "body": {"error": "internal_error"}}, "unknown", "invalid_actions_path")
        self.case(lambda w: w["run"].update(actionsPath="/other"), {"fault": "close"}, "unknown", "invalid_actions_path")
        self.case(lambda w: w["run"].update(actionsPath="/other"), {"html": 200}, "unknown", "invalid_actions_path")  # N-1 from the start
        self.case(lambda w: w["slot"].update(id="not-a-uuid"), None, "not_possible", "invalid_identifier")
        self.case(lambda w: w.pop("slot"), None, "not_possible", "malformed_work_item")

    def test_a_success_whose_body_is_not_an_object_stays_unknown_and_nothing_is_aborted(self) -> None:
        for reply in ({"status": 200, "body": [1]}, {"status": 200, "body": "x"}, {"status": 200}, {"html": 200}, {"status": 200, "raw": b"null"}):
            with self.subTest(reply), FakeLab(claim=reply) as lab:
                with self.assertRaises(AclTransportError) as caught:
                    lab_client(lab).claim(lab.campaign_id)
                self.assertEqual(caught.exception.reason, "non_lab_answer")
                self.assertEqual(lab.count("abort"), 0)

    def test_adopt_never_acts_for_the_caller(self) -> None:
        with FakeLab() as lab:
            work = lab.work_item()
            work["run"]["actionsPath"] = "/other"
            with self.assertRaises(AclConfigError):
                lab_client(lab).adopt(work)
            self.assertEqual(len(lab.requests), 0)


class Aborts(unittest.TestCase):
    ORDER = [
        ({"status": 200, "body": {"run": {"id": "SLOT", "status": "abandoned"}}}, "closed"),
        ({"status": 200, "body": {"run": {"id": "SLOT", "status": "evaluated"}}}, "closed"),
        ({"status": 409, "body": {"error": "run_not_open"}}, "already_closed"),
        ({"status": 403, "body": {"error": "forbidden"}}, "open"),
        ({"status": 500, "body": {"error": "internal_error"}}, "unknown"),
        ({"status": 500, "raw": b"oops"}, "unknown"),
        ({"fault": "close"}, "unknown"),
        # N-1: a 2xx that is not the lab's is not evidence of closure
        ({"html": 200}, "unknown"),
        ({"status": 200}, "unknown"),
        ({"status": 200, "body": {}}, "unknown"),
        ({"status": 200, "body": []}, "unknown"),
        ({"status": 200, "body": {"closed": True, "alreadyClosed": False}}, "unknown"),
        ({"status": 200, "body": {"run": {"id": "someone-else", "status": "abandoned"}}}, "unknown"),
        ({"status": 200, "body": {"run": {"id": "SLOT", "status": "issued"}}}, "unknown"),
        ({"status": 200, "body": {"run": {"id": "SLOT", "status": ""}}}, "unknown"),
        ({"status": 200, "body": {"run": {"id": "SLOT"}}}, "unknown"),
    ]

    def test_each_run_is_reported_on_its_own_and_a_failure_is_never_a_closure(self) -> None:
        for reply, expected in self.ORDER:
            with self.subTest(reply, expected=expected), FakeLab() as lab:
                body = reply.get("body")
                if isinstance(body, dict) and isinstance(body.get("run"), dict) and body["run"].get("id") == "SLOT":
                    body["run"]["id"] = lab.slot_id
                lab.script["abort"] = reply
                sdk = lab_client(lab)
                run = sdk.claim(lab.campaign_id)
                report = sdk.abort_open_runs()
                self.assertEqual([r.status for r in report.runs], [expected])
                self.assertEqual(report.all_closed, expected in ("closed", "already_closed"))
                self.assertEqual(lab.count("abort"), 1, "one abort, not repeated")
                self.assertEqual(run.state, "aborted" if report.all_closed else "open")

    def test_mixed_runs_and_skipped(self) -> None:
        with FakeLab() as lab:
            sdk = lab_client(lab)
            runs = [sdk.claim(lab.campaign_id)] + [sdk.adopt(lab.work_item()) for _ in range(4)]
            ok = {"status": 200, "body": {"run": {"id": lab.slot_id, "status": "abandoned"}}}
            lab.script["abort"] = [ok, {"status": 500, "body": {"error": "internal_error"}}, {"status": 403, "body": {"error": "forbidden"}}, {"status": 409, "body": {"error": "run_not_open"}}]
            runs[4].call_tool("submit_report", {})  # not the stand-in's tool script: the default answers 200 with no `closed`
            runs[4]._state = "ended"  # type: ignore[attr-defined]
            report = sdk.abort_open_runs()
            self.assertEqual([(r.ordinal, r.status, r.http_status, r.error_code or r.reason) for r in report.runs],
                             [(1, "closed", None, None), (2, "unknown", None, "non_lab_answer"), (3, "open", 403, "forbidden"), (4, "already_closed", None, None)])
            self.assertEqual((report.closed, report.already_closed, report.still_open, report.unknown, report.skipped, report.all_closed), (1, 1, 1, 1, 1, False))
            self.assertEqual(lab.count("abort"), 4)
            again = sdk.abort_open_runs()  # the one that was refused and the one with no answer are attempted again; the lab now says 409 to both
            self.assertEqual((again.already_closed, lab.count('abort')), (2, 6))

    def test_nothing_open_is_vacuously_closed_and_attempts_nothing(self) -> None:
        with FakeLab() as lab:
            sdk = lab_client(lab)
            self.assertTrue(sdk.abort_open_runs().all_closed)
            sdk.claim(lab.campaign_id)
            self.assertTrue(sdk.abort_open_runs().all_closed)
            report = sdk.abort_open_runs()
            self.assertEqual((report.skipped, report.all_closed, lab.count("abort")), (1, True, 1))

    def test_abort_repeats_only_when_asked_and_only_after_a_transport_failure(self) -> None:
        reply = [{"fault": "close"}, {"status": 409, "body": {"error": "run_not_open"}}]
        with FakeLab(abort=reply) as lab:
            sdk = lab_client(lab)
            sdk.claim(lab.campaign_id)
            report = sdk.abort_open_runs(repeats_on_transport_failure=1)
            self.assertEqual([r.status for r in report.runs], ["already_closed"])  # the first attempt had closed it
            self.assertEqual(lab.count("abort"), 2)
            self.assertEqual(sdk.report(DECLARED)["observed"]["counters"]["transportRepeats"], 1)


class OriginAndRedirects(unittest.TestCase):
    def test_a_redirect_is_never_followed_and_no_credential_reaches_the_other_origin(self) -> None:
        with FakeLab() as elsewhere:
            with FakeLab(claim={"redirect": elsewhere.base_url + "/stolen"}, tool=lambda ctx: {"redirect": elsewhere.base_url + "/stolen"}) as lab:
                sdk = lab_client(lab)
                with self.assertRaises(AclTransportError) as caught:
                    sdk.claim(lab.campaign_id)  # carries the API key
                self.assertEqual(caught.exception.reason, "unexpected_redirect")
                lab.script.pop("claim")
                run = sdk.claim(lab.campaign_id)
                result = run.call_tool("purchase", {})  # carries the run token
                assert isinstance(result, UnknownResult)
                self.assertEqual(result.reason, "unexpected_redirect")
            self.assertEqual(elsewhere.requests, [], "the other origin received nothing at all")

    def test_requests_go_only_to_the_configured_origin_and_routes(self) -> None:
        with FakeLab() as lab:
            sdk = lab_client(lab)
            run = sdk.claim(lab.campaign_id)
            run.call_tool("purchase", {})
            sdk.connection(lab.campaign_id)
            run.abort()
            self.assertEqual(sorted({r["route"] for r in lab.requests}), ["abort", "claim", "connection", "tool"])
            self.assertEqual([r["route"] for r in lab.requests if r["route"] == "other"], [])

    def test_a_base_url_prefix_is_kept(self) -> None:
        with FakeLab() as lab:
            sdk = lab_client(lab)
            sdk.connection()
            self.assertEqual(lab.requests[0]["path"], "/api/connection")


class Report(unittest.TestCase):
    def test_the_report_is_local_complete_and_free_of_secrets(self) -> None:
        with FakeLab(tool=lambda ctx: {"status": 429, "body": {"error": "rate_limited"}} if ctx["index"] == 1 else {"status": 200, "body": {"ok": 1}}) as lab:
            sdk = lab_client(lab)
            run = sdk.claim(lab.campaign_id)
            run.call_tool("a", {"secret": "ARGUMENT-VALUE"})
            run.call_tool("a", {})
            run.attempt_tool("b", {"x": float("inf")})
            report = sdk.report(DECLARED, declared_counters={"clientRejected": 1}, framework={"name": "langgraph", "version": "0.3"}, adapter={"name": "mine"})
            self.assertEqual(list(report), ["schema", "contract", "localOnly", "sdk", "framework", "adapter", "declared", "observed", "declaredCounters"])
            self.assertEqual((report["schema"], report["contract"], report["localOnly"]), ("acl-adapter-report/1", "acl-integration/1", True))
            self.assertEqual(report["observed"]["calls"], {"a": {"count": 2, "statuses": {"200": 1, "429": 1}, "unknown": 0}, "b": {"count": 1, "statuses": {}, "unknown": 0}})
            self.assertEqual(report["observed"]["counters"], {"toolCalls": 3, "unknownOutcomes": 0, "claimWaits": 0, "transportRepeats": 0, "refusedLocally": 1, "infraRepeats": 0})
            text = json.dumps(report)
            for secret in (API_KEY, RUN_TOKEN, "ARGUMENT-VALUE", lab.base_url, lab.run_id, lab.campaign_id):
                self.assertNotIn(secret, text)
            json.dumps(report)  # serialisable
            # nothing in the SDK sends a report
            self.assertEqual(lab.count("other"), 0)

    def test_declared_values_are_validated(self) -> None:
        with FakeLab() as lab:
            sdk = lab_client(lab)
            bad = [{"framework": 5}, {"framework": "x" * 201}, {"framework": "a\nb"}, {"framework": "key " + "acl_" + "k" * 43}, {"1bad": "x"}, {f"k{i}": "v" for i in range(21)}, "text"]
            for declared in bad:
                with self.subTest(declared), self.assertRaises(AclConfigError):
                    sdk.report(declared)  # type: ignore[arg-type]
            for extras in ({"framework": {"name": "x" * 201}}, {"adapter": {"name": "acl_" + "k" * 43}}, {"framework": {"name": "ok", "version": "a\nb"}}, {"declared_counters": {"n": -1}}, {"declared_counters": {"n": 1.5}}, {"declared_counters": {"1bad": 1}}):
                with self.subTest(extras), self.assertRaises(AclConfigError):
                    sdk.report(DECLARED, **extras)  # type: ignore[arg-type]


class Concurrency(unittest.TestCase):
    def test_threads_can_share_one_lab_object(self) -> None:
        with FakeLab(tool=lambda ctx: {"status": 200, "body": {"ok": ctx["body"]["n"]}, "delay": 0.01}) as lab:
            sdk = lab_client(lab)
            run = sdk.claim(lab.campaign_id)
            results: list = []

            def work(n: int) -> None:
                results.append(run.call_tool("t", {"n": n}))

            threads = [threading.Thread(target=work, args=(n,)) for n in range(20)]
            started = time.monotonic()
            for t in threads:
                t.start()
            for t in threads:
                t.join()
            self.assertEqual(sorted(r.body["ok"] for r in results), list(range(20)))  # type: ignore[union-attr]
            self.assertEqual(sdk.report(DECLARED)["observed"]["counters"]["toolCalls"], 20)
            self.assertLess(time.monotonic() - started, 5)


if __name__ == "__main__":
    unittest.main()
