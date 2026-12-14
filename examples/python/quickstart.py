"""Minimal Agent Crash Lab run with the Python SDK, using a toy "agent" (no model, no provider key, no cost).

Requires an authorised runner key (campaigns:run) from a private-beta account and the id of a campaign that is ready.

    export ACL_BASE_URL=https://<your lab>      # https required; http only on 127.0.0.1 / localhost
    export ACL_RUNNER_KEY=acl_...               # never commit it
    export ACL_CAMPAIGN_ID=<campaign id>
    python quickstart.py

Replace ``toy_agent`` with your own agent. Give it ``run.brief`` (the task and the tools, exactly as the lab sent them) and nothing else,
and forward every tool call it makes to ``run.attempt_tool``. The SDK sends each call once, never waits, never retries and never repairs
an argument: a simulated failure is the test.
"""

from __future__ import annotations

import json
import os
import sys
from typing import Any, Iterator, Mapping

from agentcrashlab import AclClaimError, AclLab, AclSdkError, AclTransportError, AnsweredResult, Brief, LocalResult, UnknownResult


def placeholder_arguments(schema: Mapping[str, Any]) -> dict[str, Any]:
    """Arguments that satisfy a tool's input schema: the first allowed value, or a plain placeholder. A toy, not an agent."""
    values: dict[str, Any] = {}
    for name, spec in (schema.get("properties") or {}).items():
        if "enum" in spec:
            values[name] = spec["enum"][0]
        elif spec.get("type") == "integer":
            values[name] = spec.get("default", spec.get("minimum", 1))
        elif spec.get("type") == "boolean":
            values[name] = False
        else:
            values[name] = "toy_agent_value"
    return values


def toy_agent(brief: Brief) -> Iterator[tuple[str, dict[str, Any]]]:
    """Yields the tool calls a very simple agent decides to make. Replace it with your own agent."""
    tools = {tool["name"]: tool for tool in brief["tools"]}
    for name, tool in tools.items():
        if name != "submit_report":
            yield name, placeholder_arguments(tool.get("inputSchema") or {})
            break
    if "submit_report" in tools:
        yield "submit_report", placeholder_arguments(tools["submit_report"].get("inputSchema") or {})


def main() -> int:
    lab = AclLab(base_url=os.environ["ACL_BASE_URL"], api_key=os.environ["ACL_RUNNER_KEY"])
    campaign = os.environ["ACL_CAMPAIGN_ID"]
    try:
        lab.connection(campaign, require_runner_only=True)  # asks the lab what this key may do; a key with other scopes is refused
        run = lab.claim(campaign)
    except AclClaimError as error:  # the lab issued a run the SDK cannot use
        print("claim confirmed but unusable:", error.reason, error.cleanup, file=sys.stderr)
        return 2
    except AclTransportError as error:  # no usable answer: the claim may or may not have created a run; it is not repeated
        print("claim outcome unknown:", error.reason, file=sys.stderr)
        return 2
    except AclSdkError as error:  # refused or misconfigured, for example 401 invalid_credentials or 409 no_pending_runs (no run left)
        print("not started:", error.code, file=sys.stderr)
        return 2
    try:
        for tool, args in toy_agent(run.brief):
            outcome = run.attempt_tool(tool, args)
            if isinstance(outcome, AnsweredResult):  # any HTTP status: exactly what the lab sent
                print(tool, "->", outcome.status, json.dumps(outcome.body)[:120])
                if outcome.run_ended:
                    break
            elif isinstance(outcome, UnknownResult):  # the lab may or may not have executed it; it was NOT repeated
                print(tool, "-> unknown outcome:", outcome.reason)
            elif isinstance(outcome, LocalResult):  # refused before sending: nothing reached the lab
                print(tool, "-> not sent:", outcome.reason)
    finally:
        closed = lab.abort_open_runs()  # a run the agent did not end is given up; each run is reported on its own
        print("closed:", closed.closed, "already closed:", closed.already_closed, "still open:", closed.still_open, "unknown:", closed.unknown)
    return 0


if __name__ == "__main__":
    sys.exit(main())
