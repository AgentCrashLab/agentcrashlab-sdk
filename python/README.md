# Agent Crash Lab: Python SDK (draft)

> **Private beta.** Using this SDK against Agent Crash Lab requires an authorised runner key issued to an invited account. See the [repository README](../README.md) and [getting started](../docs/getting-started.md).

Implements the contract `acl-integration/1` ([`docs/contract/`](../docs/contract/)) for Python 3.11+. **Draft, not published.** The package name `agentcrashlab` is proposed and not registered anywhere, and the package is marked `Private :: Do Not Upload` so it cannot be uploaded to an index by accident. License: Apache-2.0. It has not had an independent audit yet.

- **Standard library only, zero runtime dependencies.** HTTP is `http.client`; threads are `threading`. No `requests`, no `httpx`, no `pydantic`.
- **No model, no provider key, no network beyond the lab you point it at.** It is not an agent and not a framework adapter; recipes (OpenAI, Anthropic, LangGraph) come later and sit on top of it.
- **Same guarantees and the same shapes as the JavaScript SDK** (`../javascript`), in Python naming.

## Quick start

```python
import os
from agentcrashlab import AclLab, AclClaimError, AclTransportError, AnsweredResult, UnknownResult, LocalResult

lab = AclLab(base_url="https://your-lab.example.com",  # https required; http only on 127.0.0.1, ::1, localhost
             api_key=os.environ["ACL_RUNNER_KEY"])      # a runner key (campaigns:run). Not a control key, not a model key.

lab.connection(campaign_id, require_runner_only=True)   # preflight: asks the lab what the key may do; claims nothing

run = lab.claim(campaign_id)       # one run; NOT repeated for you if it fails
brief = run.brief                  # deep, read-only copy of EXACTLY what the lab sent (every field). Give the agent this and nothing else.

outcome = run.attempt_tool("purchase", {"idempotencyKey": "..."})
# AnsweredResult  -> status, body, headers, failure_class, run_ended   (any HTTP status, errors included; body untouched)
# UnknownResult   -> no usable answer; the lab MAY have executed it; never repeated
# LocalResult     -> refused before sending (nothing reached the lab): reason, message

closed = lab.abort_open_runs()     # a per-run report; see "Closing runs"
```

The agent's own `submit_report` call ends the run (`outcome.run_ended`). After that, or after a `401`, calls refuse locally and send nothing. A complete example is in [`../examples/python/quickstart.py`](../examples/python/quickstart.py).

## What the SDK enforces (and why)

| Behaviour | Why |
| --- | --- |
| Exactly **one** request per `call_tool` / `attempt_tool`. No retry, no backoff, no wait. | A scenario answer such as `429 rate_limited` + `Retry-After` or `504 gateway_timeout` **is** the test. Waiting or repeating would change what is measured. |
| Answers are returned **unchanged** whatever the status; `failure_class` is metadata (F1 scenario, F2 input rejected, F3 infrastructure). | You decide what your agent sees. Redaction applies to the SDK's own errors, never to what the agent receives. |
| No answer, a dropped connection, a timeout, a proxy page, a `500`, a redirect, a non-JSON body gives `UnknownResult`. Never repeated. | The lab may have executed the call. |
| Arguments are sent **as given**. Anything JSON cannot carry faithfully (NaN/Infinity, tuples, sets, bytes, custom classes, cycles, non-string keys, integers beyond 2**53-1, lone surrogates) and an argument named `type` are **refused before sending**. | Silent loss or rewriting would be a silent change of the experiment. |
| `claim` is repeated **only** after `429 run_quota_exceeded` and only if you pass `quota_retry=QuotaRetry(attempts, delay_ms)`. | A claim is not idempotent. A lost claim answer may have issued a slot to no one (L-04). |
| `abort`, `reissue_token` and `connection` repeat after a transport failure **only** if you pass `repeats_on_transport_failure=n`; it is counted in the report. | Their end state is the same when repeated. |
| `call_tools(calls, mode)` requires `"sequential"` or `"concurrent"` and never serialises silently (concurrent = one thread per call). | What you declare is what happens. |
| `https` only; plain `http` only on loopback. Redirects are never followed and no proxy is used. Requests go only to the configured origin and to the lab's own routes. TLS certificates are verified. One overall deadline and a size cap per response. | A credential must never travel to another origin. |
| The runner key and the run token live in slotted private attributes: not in `repr`, `str`, `to_dict`, the report, a log line or an error; the objects refuse `pickle` and `copy`. | Secrets stay out of logs and prompts. |

## Several calls at once

```python
items = run.call_tools([("lookup", {"id": 1}), ("lookup", {"id": 2})], "sequential")   # each sent after the previous answer
items = run.call_tools([ToolCall("lookup", {"id": 1}), {"tool": "lookup", "args": {"id": 2}}], "concurrent")  # all sent at once
# items: list[BatchItem(index, tool, result)] -- one per call, in emission order, never fewer.
```

Every call comes back as exactly one of three things: an **answer**, an **unknown** outcome, or a **local** refusal. One call that cannot be sent never discards the answers of calls already executed. The report measures concurrency **per run**, so two sequential runs that merely overlap in time are still sequential.

## Closing runs

`abort_open_runs()` tries one abort for each run it knows to be open and **returns a report; it never raises and never calls a failure a success**. `closed` requires the lab's own answer (`{"run": {"id": <that slot>, "status": ...}}` with a status other than `issued`); `already_closed` is a `409 run_not_open`; `open` is a refusal by the lab; **`unknown` is anything else, including a 500, an empty or non-JSON `200`, or a dropped connection**. `all_closed` is true only with evidence.

A claim the lab confirmed but whose work item cannot be used raises `AclClaimError` (not an unknown outcome). The SDK tries one abort and `error.cleanup["result"]` says what came of it (`closed`, `already_closed`, `failed`, `unknown`, `not_possible`).

## Errors

All derive from `AclSdkError` (`.code` is stable and safe to log, `.to_dict()` carries only stable fields): `AclConfigError` (nothing was sent), `AclUsageError` (nothing was sent), `AclHttpError` (the lab refused; `.body` is a redacted diagnostic copy, outside `str`/`repr`/`to_dict`), `AclTransportError` (unknown outcome), `AclClaimError`.

## The local report

`lab.report(declared, declared_counters=..., framework=..., adapter=...)` returns the `acl-adapter-report/1` document: what **you declared** (flat strings, validated, scanned for credentials) next to what the SDK **observed on its own requests**. It contains no key, token, URL, run id or argument, and the SDK has no function that sends it anywhere.

## Limits (read before relying on it)

- Python cannot make attributes truly private: arbitrary code running in the same process can read the key. The SDK does not defend against hostile code in your process, and says so; it defends against accidents (logs, errors, prompts, serialisation).
- `http.client` does not use proxies; a corporate proxy is not supported in this draft.
- A synchronous API only (threads for concurrent batches). An asyncio variant is not provided.
- The SDK treats any 2xx JSON object as confirmation of a claim (the lab answers `201`; the status code itself is not distinguished).

## Conformance

The SDK is checked by the **same** kit as the JavaScript SDK (`javascript/kit`, rules C-01 to C-20) through the language-neutral `acl-adapter-protocol/1` (`../docs/contract/adapter-protocol.md`). `agentcrashlab._conformance_adapter` is a ~150-line server that maps the kit's twelve messages onto the SDK:

```
node javascript/dist/kit/cli.js --json -- python -m agentcrashlab._conformance_adapter --mode concurrent
```

## Development

Tools used only to build and check (never installed by users, never imported by the package): `setuptools==80.9.0` (build backend), `build==1.3.0`, `mypy==1.19.1` (strict typing). Everything else is the standard library.

```
python -m venv .venv && .venv/Scripts/python -m pip install -r requirements-dev.txt
python scripts/run_tests.py                 # unit tests against the source tree (Node on PATH for the kit tests)
python -m mypy --strict src ../examples/python  # types
python scripts/verify_package.py            # build, install in a clean venv outside the repo, run everything from there
```
