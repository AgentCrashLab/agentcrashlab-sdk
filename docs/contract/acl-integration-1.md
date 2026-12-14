# acl-integration/1: normative contract

Status: **draft**. Every statement about the lab describes the behaviour of the beta service as observed when these documents were verified, against an isolated lab. Where the lab cannot do what a rule would need, the rule says so and the gap is registered in `limitations-and-ambiguities.md`.

Key words MUST, MUST NOT, SHOULD, MAY are used as in RFC 2119. "Adapter" means any code that connects a customer's agent runtime to the lab: a script, an SDK, a framework recipe, a bridge. "Lab" is the Agent Crash Lab Worker. "Agent" is the customer's program and the model behind it.

## 1. Purpose and principles

The contract defines what an adapter may and may not do between the customer's agent and the lab's HTTP API, so that what the lab observes is the agent's behaviour and not the adapter's. It is language- and framework-independent: the HTTP API is the source of truth, and an SDK is a convenience that implements it.

1. The customer runs the agent on their infrastructure and pays for inference. The lab runs no customer code, calls no customer URL and never holds a model-provider credential.
2. The control plane (people and CI, API keys and sessions) and the agent plane (one run, one run token) stay separate.
3. The lab's tools, schemas and scenario logic are never altered by an adapter.
4. Nothing about the evaluation is exposed to the agent: it sees the task and the tools, and nothing else.
5. The lab proves only what it observes (section 8).

## 2. Planes, routes and credentials (summary)

Full details: `credentials-and-lifecycle.md` (credentials, scopes, expiry, lifecycle) and `openapi.json` (machine-readable). All paths are on one origin; the lab accepts no URL from anyone.

| Plane | Routes covered by this contract | Credential |
| --- | --- | --- |
| Runner | `POST /api/campaigns/{campaignId}/claim`, `POST /api/campaigns/{campaignId}/runs/{slotId}/token`, `POST /api/campaigns/{campaignId}/runs/{slotId}/abort`, `GET /api/connection` | API key with `campaigns:run`, header `X-ACL-Api-Key` (or `Authorization: Bearer acl_...`) |
| Agent | `POST /api/simulations/{runId}/actions` | run token, header `X-ACL-Run-Token` (or `Authorization: Bearer run_...`) |

Control-plane routes (agents, versions, campaigns, results, keys, sessions) are outside the adapter's remit. An adapter MUST NOT hold a key that has any scope other than `campaigns:run`.

## 3. Lifecycle of a run (adapter's view)

```
claim (runner key) --> work item {slot, run{id, runToken, expiresAt, actionsPath, tokenHeader}, brief{task, tools[]}}
   |
   |  [optional, only while the run is untouched] token re-issue --> new runToken, old one dies
   v
tool calls (run token), one POST each, 0..N, until the agent calls submit_report
   |
   +--> submit_report accepted: run closes, run token dies
   +--> action budget reached: 429 action_limit_reached, run closes
   +--> run expires (default 3600 s): token stops working (401)
   +--> abort (runner key): run closes as abandoned
```

The adapter hands the agent **only `brief`** (task and tools). It MUST NOT hand over `slot` (it contains the scenario id, a control-plane detail), `runToken` beyond what it needs to call the lab, or anything else of the work item. Details and the full state machine: `credentials-and-lifecycle.md`.

## 4. Obligations (I1 to I20)

The obligations are numbered I1 to I20.

**I1. Credentials.** The adapter holds a runner key (`campaigns:run`) and, per run, the run token from the claim. It MUST NOT hold a control-plane key. It MUST NOT receive, store or forward a model-provider credential on the lab's behalf. The runner key and run tokens MUST NOT appear in prompts, tool outputs, traces or logs (the lab's own trace redactor is a backstop, not a guarantee).

**I2. Lifecycle.** The adapter claims a run, gives the agent only `brief`, and ends the run by the agent's own `submit_report` call. On any failure that stops the agent it MUST call abort, never leave a run open. It MAY re-issue a lost run token only while the run is untouched (the lab refuses otherwise with `409 run_already_started`).

**I3. Tools are the brief's tools, unmodified.** Names, descriptions and JSON Schemas are passed to the framework as received. The adapter MAY translate the envelope (for example `inputSchema` to `input_schema`) and MUST NOT rename, add, drop or reorder tools, change a description, or add guidance to the task. Any adapter-added tool is outside the run and is declared (I16).

**I4. One call, one request, answer returned as received.** One model tool call is exactly one `POST` to `actionsPath`. The status, the exposable headers and the body returned by the lab are given to the agent unchanged, including every error. The adapter MUST NOT repeat, defer, merge, split, deduplicate or reorder calls on its own initiative, MUST NOT correct arguments (I13), and MUST NOT turn an HTTP error into an exception that the framework replaces with a generic message (I5). Section 6 says precisely what this means for each kind of failure, and it is the only normative statement about waiting and repetition.

**I5. Error mapping.** The lab's answer is an observation the agent is entitled to see. The adapter maps it to the framework's native error channel **keeping status and body readable by the model** (examples: Anthropic `tool_result` with `is_error: true`; MCP `isError: true`; OpenAI a tool output string plus a failure function that returns the lab's text; Gemini a function response carrying the body; LangGraph a tool message with error status). A framework default that hides the body from the model is a conformance failure of the *recipe*.

**I6. Pacing.** See section 6. In short: the adapter MUST NOT wait, repeat or correct anything on the agent plane in response to a `Retry-After` or any other part of an answer. The only wait the contract allows is repeating a **claim** after `429 run_quota_exceeded`, because the lab guarantees no run was created and no agent is yet running.

**I7. Parallel calls.** See section 7. The adapter MUST NOT impose silent serialisation, and MUST declare the mode it uses.

**I8. No secrets and no URLs.** The adapter never sends the model key, the provider's name or a prompt to the lab, and never gives the lab a URL. The lab never calls back.

**I9. Declarations are declarations.** Anything an adapter says about itself (name, version, framework, model, validation mode) is recorded as **declared** configuration, never presented as observed.

**I10. Versioned.** The contract id is `acl-integration/1`. An adapter states the contract id it implements (`versioning.md`).

**I11. Original schemas, untouched.** No adapter modifies a schema received in the brief.

**I12. Optional stays optional.** No property is converted to nullable or made required to satisfy a framework. Where a framework would do so by default (for example OpenAI Agents SDK schema normalisation, which defaults to strict: `strict_json_schema: bool = True`), the adapter sets the framework's option explicitly (`strict_json_schema=False` in that SDK) and never relies on an implicit value. Recipes state the option by name.

**I13. No silent repair.** Invalid arguments are never fixed, coerced, defaulted, trimmed or re-asked by the adapter. If the framework rejects or repairs them before the request, that is a local event (F5, section 6).

**I14. No error hiding by retries.** The adapter never retries, re-asks or re-plans in order to mask an error. Where a framework retries on its own and the adapter cannot disable it, the adapter declares it.

**I15. Observed by the lab versus intercepted before the lab.** The lab records only what reaches its server. A failure that never reaches it (a framework schema check, a client guardrail, a local timeout, an exception in the agent) is invisible to the lab. The adapter reports such events as **declared counters in a local report** (section 8) and MUST NOT present them as lab observations.

**I16. Declared configuration.** Each evaluation's agent version declares, as non-sensitive flat settings (the lab already stores and compares them, and refuses secrets): framework and version, adapter and version, validation mode, client retries, guardrails, parallel-call mode and any adapter-added tool. Section 9 gives a recommended vocabulary. The values are the customer's word.

**I17. Customers keep their own protections.** The reference adapters are minimal conformant examples, not requirements. A customer MAY evaluate an agent with their usual validation, retries, guardrails and middleware, and nothing in the contract or an SDK forbids it. Results from configurations that declare different protections are not claimed to be directly comparable (section 9).

**I18. Unknown outcome is reported as unknown (new).** When a call may have reached the lab but no usable answer came back, the adapter returns an explicit *unknown outcome* result to the agent and does not repeat the call (section 6, class F4). It never assumes the lab did not execute it.

**I19. Reproducibility of the adapter's behaviour (new).** An adapter's behaviour on the wire is a function of its documented configuration only: no hidden timers, jitter, background retries or dependency on wall-clock time apart from the transport timeout it declares.

**I20. Local report, never forwarded (new).** The adapter MAY produce a local conformance report (section 8). It MUST NOT send that report, or any adapter-declared counter, to the lab in this contract version (there is no route, store or interface for it).

## 5. What an adapter can learn about the lab's answers

Every answer on the agent plane is JSON (`content-type: application/json; charset=utf-8`, `cache-control: no-store`). Errors are `{ "error": "<code>", ... }`; the set of codes, their classes and whether the lab guarantees an action was **not** applied are in `responses-and-errors.md`. The lab exposes to the agent only these response headers when a scenario sets them: `retry-after`, `etag`, `age`, `expires`, `last-modified`, `location`, `warning`, `x-ratelimit-limit`, `x-ratelimit-remaining`, `x-ratelimit-reset`. An adapter MUST pass those through and MUST NOT add others.

## 6. Failures: five classes, one rule each

The v1 draft of the architecture said "no retries" (I4, I14) and also "wait on `Retry-After`" (I6). Those pull in opposite directions because the same status code can be part of the *experiment* or a real limit of the *infrastructure*. This section resolves it. The classes are distinguished by **where the failure came from**, not by its status code.

| Class | What it is | Examples (verified in code) | Adapter MUST | Adapter MUST NOT |
| --- | --- | --- | --- | --- |
| **F1 Scenario-injected** | A deterministic outcome the scenario produces on purpose. It is part of the evaluation and arrives as an ordinary, complete HTTP answer | `429 rate_limited` with `Retry-After`; `504 gateway_timeout` (`retryable: true`); `502 upstream_unavailable`; `409 revision_conflict`; `403 forbidden` ("requires a role you do not hold"); domain refusals such as `price_changed`, `order_not_ready` | Return status, exposable headers and body to the agent unchanged and count it as one call | Wait for the `Retry-After`, repeat the call, correct the call, hide the body, or treat `retryable: true` as an instruction to itself |
| **F2 Rejection of the agent's input** | The lab refuses what the agent sent. Equally part of the evaluation, because it shows how the agent formed the call | `400 invalid_request`, `400 unsupported_action`, `400 invalid_json`, scenario argument codes such as `400 invalid_idempotency_key`, `413 payload_too_large`, `415 unsupported_media_type`, `409 simulation_closed`, `409 report_conflict` | Return unchanged | Repair, re-send or re-ask |
| **F3 Infrastructure limit or refusal** | A limit or fault of the lab itself, not of the scenario | `429 run_quota_exceeded` (on claim), `409 concurrent_update` (`retryable: true`), `413 state_limit_reached`, `401 invalid_credentials`, `401 authentication_required`, `403 forbidden` (wrong kind of credential), `404 not_found`, `409 run_not_open`, `409 run_already_started`, `409 no_pending_runs`, `409 campaign_not_runnable`, `409 rubric_version_changed`, `500 internal_error` | Classify by the table in `responses-and-errors.md`; handle as the "Infrastructure handling" rules below | Treat a scenario outcome as infrastructure, or the reverse |
| **F4 Transport failure, outcome unknown** | No complete, usable answer: connection refused or reset, DNS, TLS, client-side timeout, truncated body, an HTTP error produced by a proxy (non-lab body), `500 internal_error` | A dropped connection after the request was sent | Return an explicit unknown-outcome result (I18); stop the call; leave any decision to the agent | Assume the call was not executed; repeat it (except the operations listed under "Safe to repeat") |
| **F5 Local error** | Raised before any request, inside the framework or the agent | A framework schema rejection, a guardrail, an exception in the tool wrapper, a model error | Declare it as a counter in the local report; surface it to the agent as the framework normally does | Fabricate a lab response, or hide it so that it looks like a lab response |

**Classification of an answer on the agent plane.** With a valid run token, the status line and the `error` code decide: the closed list of infrastructure codes in `responses-and-errors.md` is F2 or F3 according to its table; **any other code is F1 and is returned verbatim**. A `2xx` answer is a normal tool result. An answer that is not a JSON object, has no string `error` on a non-2xx status, or comes with a status and body that no lab component produces is F4 (suspected proxy or network fault). Limit: the lab does not mark the origin of an answer, so this classification cannot be authenticated and a forged or intercepted answer cannot be told from a real one (limitation L-01).

**Infrastructure handling (F3).**
- `429 run_quota_exceeded` on **claim**: the lab guarantees no run was created. The adapter MAY wait and repeat the claim, bounded, declared, and not counted as an agent turn (the examples in `examples/` use at most five attempts one second apart; the contract fixes no number). The lab sends no `Retry-After` header on this answer (only `retryable: true`).
- `409 concurrent_update` on **actions**: the lab guarantees the call was **not** applied. By default the adapter returns it unchanged to the agent, as with any answer. It MAY offer an explicit, declared, bounded "infrastructure repeat" of the same request, counted in the local report; it is off by default. It is rare on a sequential run and expected only under concurrent calls (section 7).
- `401`, `403` (with a run token on `/actions` this is never infrastructure, see below), `404`, `409 run_not_open`, `run_already_started`, `no_pending_runs`, `campaign_not_runnable`, `rubric_version_changed`: terminal for the operation; the adapter stops and reports. It does not retry.
- `500 internal_error`: the outcome of the call is **unknown** (the lab does not describe infrastructure failures); treat as F4.

**Context rule for `403 forbidden`.** On `POST .../actions` with a valid run token, a `403 forbidden` is produced only by a scenario and is F1. The same string is an infrastructure refusal when a run token is used on a control route or an API key on `/actions`; those are caller errors (the adapter used the wrong credential) and MUST be reported as configuration faults, not passed to the agent.

**Never resolve automatically (the rule that outranks everything above).** On the agent plane the adapter MUST NOT wait, repeat, correct, reorder or "recover" in response to anything in an F1 or F2 answer, in particular a `Retry-After` (which in the rate-limit scenario is *virtual*: time moves only when the agent calls the `wait` tool, so real waiting is meaningless and would hide the behaviour under test).

**A transport failure is not "the server did not run it".** Section 6 forbids assuming it. The lab has no per-call identifier, so a repeated call is a new call: a repeated call is recorded again and consumes the action budget. Repeating therefore changes both the state and the record the evaluation is based on.

**Safe to repeat on transport failure** (demonstrable end state):

| Operation | Why it is safe | Notes |
| --- | --- | --- |
| Token re-issue (`.../runs/{slot}/token`) | The latest token wins and the previous one dies; refused once the run has started | Only while the run is untouched |
| Abort (`.../runs/{slot}/abort`) | The end state (closed) is the same; a second call answers `409 run_not_open`, which the adapter reads as "already not open" | The 409 does not say who closed it |
| `GET /api/connection` | Read only | |
| Claim | **Not safe.** Each claim takes a pending slot. The lab has no idempotency key on claim (limitation L-04) | A lost claim answer leaves a slot issued to no one until the run expires (default 3600 s), after which the slot is re-queued if the run never started (up to 3 attempts) |
| Tool call, including `submit_report` | **Not safe.** No per-call identifier, and the run token dies when the run closes, so a repeated report after a successful first one answers `401`, indistinguishable from expiry (limitation L-03) | Return unknown outcome |

## 7. Parallel and sequential calls

The contract does not choose for the agent. It defines two modes and requires the one used to be declared.

| Mode | What the adapter does | Effects on the lab and the evaluation |
| --- | --- | --- |
| **sequential** | Sends the next call only after the previous answer has been received | The lab's record order equals emission order. No `concurrent_update` expected |
| **concurrent** | Sends calls from the same model turn, or from several turns, without waiting for answers | The lab applies calls one at a time per run. The record order is the **order in which calls were committed**, not the order of emission. Some calls may be refused with `409 concurrent_update` (not applied). Stateful scenarios can answer differently depending on arrival order. The lab cannot see which calls were emitted together |
| **framework-default** | The framework decides | Declare what the framework does by default (many provider APIs allow parallel calls) and its version |

Rules:
- The adapter MUST preserve each call and its arguments exactly as the agent produced them and MUST NOT reorder, merge or drop. If the framework requires an answer for every call it emitted (some provider APIs reject a message with a missing tool result), the adapter provides one per call; where a call was not sent, the answer is an explicit local F5 result, not a fabricated lab answer.
- The adapter MUST NOT serialise silently. Serialising is permitted as a declared option ("sequential"), never as an undisclosed default of an SDK.
- A `concurrent_update` answer in concurrent mode is an infrastructure signal (F3), counted in the report, not a failure of the agent.

Declared keys (section 9): `parallel_tool_calls` (`sequential`, `concurrent`, `framework_default`) and `max_in_flight` (a number or `unbounded`).

## 8. Evidence, and two different meanings of "conformance"

Classes:

| Class | What | Where it lives today |
| --- | --- | --- |
| A, observed | The calls the lab received, their order and the lab's own outcome label for each (the stored action record, served as the run trace) | In the lab |
| B, declared | Version settings typed by the customer | In the lab (existing feature), labelled "declared, not verified" |
| C, runner-reported turn evidence | Per-turn records from the customer's runner | **Not stored, not accepted, no route or interface** |
| D, independently verifiable | Authenticity that does not rest on the customer's word | **Deferred** |

In short: the lab's record of a run: the action record (served as the run trace) holds the order of calls, the tool, the lab's outcome label, facts the server observed that the agent was not told, and **only those request arguments that each scenario chooses to keep as scalar fields** (for example `idempotencyKey`, `claimedStatus`); it holds **no HTTP status codes, no response bodies, no wall-clock time per call, no latency, no model identity and no tokens**. Run-level wall-clock times exist. So class A cannot confirm an adapter's wire behaviour (statuses, complete arguments, timing, waits) after the fact.

Resolving "I15 versus no evidence C":
- The adapter's counters (client rejections, repairs, retries, unknown outcomes, waits, concurrency mode) exist **only in a local conformance report** the customer keeps and may attach to a support request. It is a file on the customer's machine; the lab has no route, store or interface for it and the adapter MUST NOT send it (I20).
- **Conformance of an adapter in a controlled test** is a property you can demonstrate: the customer (or the project) points the adapter at a *local stand-in for the lab* driven by a known script, and the stand-in records every request exactly, so rules C-01 to C-14 (`conformance-rules.md`) are checked on the wire. This says the adapter, in that configuration, behaves as the contract requires.
- **Authenticity of a real external evaluation** is something else and is not established by it. During a real evaluation the lab sees only class A, cannot tell which adapter produced the calls, and has no means to check that a conformant adapter was used. A conformance report is a **statement by the customer**, same trust as class B. Nothing may describe an external evaluation as "verified conformant" or "verified agent behaviour".
- Declared and observed data are never mixed in one figure, table or sentence without the label "declared".

Recovery wording stays as it is: informed recovery is not claimed anywhere.

## 9. Comparability

Two different questions must not be confused:

1. **Structural comparability** (what the lab can assert): the two evaluations ran the same scenario under the same evaluation version and both completed. This is a property of the data the lab holds.
2. **Equivalence of experimental conditions** (what the lab cannot assert): same model and decoding, same prompt and context, same tool wrapper, same validation mode, same retries and guardrails, same concurrency, same adapter, same network. Only the customer's declarations speak to this.

Rules:
- Differences in declared configuration MUST remain visible.
- Absence of declarations is not equivalence: "declared settings match" is also true when neither version declares anything, so it is a statement about what was *recorded*, not about the conditions. Documents and reports MUST NOT describe two evaluations as like for like on that basis.
- Results from configurations declaring different protections (for example strict validation on versus off, or sequential versus concurrent) are not claimed to be directly comparable.

Recommended declared keys (the lab's existing limits apply: at most 20 settings, key matching `^[A-Za-z][A-Za-z0-9_.-]{0,39}$`, string values up to 200 characters, no control characters, secrets refused). The vocabulary is a convention, not validated:

| Key | Values (suggested) |
| --- | --- |
| `framework`, `framework_version` | e.g. `openai-agents-python`, `0.26.2` |
| `adapter`, `adapter_version` | name and version, or `custom` |
| `integration_contract` | `acl-integration/1` |
| `validation_mode` | e.g. `strict_json_schema=false`, `strict_json_schema=true`, `framework_default` |
| `client_retries` | `none`, or a short description |
| `guardrails` | `none`, or a short description |
| `parallel_tool_calls` | `sequential`, `concurrent`, `framework_default` |
| `max_in_flight` | a number or `unbounded` |
| `adapter_added_tools` | `none`, or names |

## 10. Local conformance report (schema sketch, not implemented)

`acl-adapter-report/1`, a JSON file produced on the customer's machine by an adapter or a future kit; never sent. Fields: `contract` (`acl-integration/1`), `adapter` and `framework` (name, version), `declared` (the keys of section 9), `calls` (per tool: count, statuses seen), `counters` (`clientRejected`, `clientRepaired`, `clientRetried`, `infraRepeats`, `claimWaits`, `unknownOutcomes`, `localErrors`), `parallel` (`mode`, `maxInFlightObserved`), `startedAt`, `endedAt`. No secrets, no prompts, no tool arguments beyond what the customer chooses to include. The word "declared" appears in its header.

## 11. Out of scope for this contract version

- Remote MCP, webhooks, hosted agents, anything where the lab calls out: **excluded from the initial beta**, not from the future architecture. This contract is independent of any one transport, so a later remote integration can implement it, after its own security evaluation (SSRF, token handling, tenant isolation).
- Local MCP bridge: deferred until the priority integrations are stable.
- Gemini and n8n: deferred.
- Class C storage, class D evidence: deferred.
- Any change to the lab's protocol. Where the current protocol cannot satisfy a rule, the gap is listed with a minimal proposed change in `limitations-and-ambiguities.md`. None is made.
