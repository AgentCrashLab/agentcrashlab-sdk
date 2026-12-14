"""Regressions for the four minor observations of an independent audit of the Python SDK. Each fails on the code before the fix."""

from __future__ import annotations

import socketserver
import threading
import time
import unittest

from agentcrashlab import AclConfigError, AclLab, AclTransportError, AnsweredResult
from agentcrashlab.errors import redact_for_diagnostics
from support import API_KEY, FakeLab, lab_client


class SlowDrip(socketserver.BaseRequestHandler):
    def handle(self) -> None:
        self.request.recv(4096)
        self.request.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 200\r\n\r\n")
        try:
            for _ in range(30):
                self.request.sendall(b" ")
                time.sleep(0.05)
        except OSError:
            pass


class ObsPy01(unittest.TestCase):
    def test_a_body_dripped_one_byte_at_a_time_cannot_outlast_the_overall_deadline(self) -> None:
        with socketserver.ThreadingTCPServer(("127.0.0.1", 0), SlowDrip) as server:
            server.daemon_threads = True
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                lab = AclLab(base_url=f"http://127.0.0.1:{server.server_address[1]}", api_key=API_KEY, timeout_ms=250)
                started = time.monotonic()
                with self.assertRaises(AclTransportError) as caught:
                    lab.connection("00000000-0000-4000-8000-000000000001")
                self.assertLess(time.monotonic() - started, 0.9, "the deadline was 250 ms; the drip would have taken 1.5 s")
                self.assertEqual(caught.exception.code, "timeout")
            finally:
                server.shutdown()


class ObsPy02(unittest.TestCase):
    def test_a_credential_in_a_long_string_is_redacted_before_truncation(self) -> None:
        for padding in (0, 440, 480, 500, 520, 2000):
            shown = redact_for_diagnostics("x" * padding + " " + API_KEY + " " + "y" * 500)
            self.assertNotIn(API_KEY, shown)
            self.assertNotIn("acl_kkkk", shown, f"no partial credential prefix may survive (padding {padding})")


class ObsPy03(unittest.TestCase):
    def test_a_late_401_of_a_sibling_call_does_not_turn_an_ended_run_into_a_dead_one(self) -> None:
        def tool(ctx):  # type: ignore[no-untyped-def]
            if ctx["type"] == "submit_report":
                return {"status": 200, "body": {"ok": True, "closed": True}, "delay": 0.02}
            return {"status": 401, "body": {"error": "invalid_credentials"}, "delay": 0.15}

        with FakeLab(tool=tool) as lab:
            run = lab_client(lab).claim(lab.campaign_id)
            items = run.call_tools([("submit_report", {}), ("a", {}), ("b", {})], "concurrent")
            self.assertEqual([i.result.status for i in items if isinstance(i.result, AnsweredResult)], [200, 401, 401])
            self.assertEqual(run.state, "ended")

    def test_a_401_on_an_open_run_still_kills_it(self) -> None:
        with FakeLab(tool=lambda ctx: {"status": 401, "body": {"error": "invalid_credentials"}}) as lab:
            run = lab_client(lab).claim(lab.campaign_id)
            run.call_tool("a", {})
            self.assertEqual(run.state, "dead")


class ObsPy04(unittest.TestCase):
    def test_reissue_refuses_a_token_that_is_not_run_token_shaped(self) -> None:
        with FakeLab() as lab:
            lab.script["reissue"] = [{"status": 200, "body": lab.work_item(run={"id": lab.run_id, "runToken": "run_short", "actionsPath": lab.actions_path})}]
            run = lab_client(lab).claim(lab.campaign_id)
            with self.assertRaises(AclTransportError) as caught:
                run.reissue_token()
            self.assertEqual(caught.exception.code, "non_lab_answer")

    def test_adopt_refuses_a_brief_that_is_not_json_data_as_a_config_error(self) -> None:
        with FakeLab() as lab:
            client = lab_client(lab)
            with self.assertRaises(AclConfigError) as caught:
                client.adopt(lab.work_item(brief={"task": "t", "tools": [], "bad": {1, 2}}))
            self.assertEqual(caught.exception.code, "invalid_work_item")


if __name__ == "__main__":
    unittest.main()
