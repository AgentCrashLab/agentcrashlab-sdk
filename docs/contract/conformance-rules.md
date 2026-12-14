# Conformance rules

Part of `acl-integration/1`. The JavaScript package implements these rules as a runnable kit (section 7).

## 1. What conformance means here, and what it cannot mean

**Conformance of an adapter in a controlled test**: the adapter, pointed at a *stand-in lab* that the kit runs on loopback and that follows a script, behaves as the contract requires. The stand-in records every request byte for byte (method, path, headers, body, order, timing), which the real lab does not (its record omits HTTP statuses, bodies and per-call wall-clock time, and keeps only the argument scalars each scenario stores). The stand-in is test tooling, not part of the product, and sends scripted answers, including simulated `Retry-After`, `504` and `429`.

**Authenticity of a real external evaluation**: not established by any rule below. A passing report is a statement the customer makes, with the trust of declared configuration. No document or interface may describe a real evaluation as "verified conformant".

The kit never calls a model and never needs a provider credential: the "agent" in the controlled test is a script (or a fake model object returning canned tool calls) driven through the adapter.

## 2. Where each rule is checked

| Source | Can establish | Cannot establish |
| --- | --- | --- |
| **Stand-in lab (wire log)** | Request count and order, exact bodies and headers, absence of retries and waits, timing between calls, what the adapter returned to the framework (the kit's fake framework hook records it) | Anything in a real run |
| **Real lab trace** (the record of a run, read in the workspace) | Number and order of recorded calls and the lab's outcome label for each (for example a repeated call shows as a second entry) | HTTP statuses, bodies, per-call wall-clock time, and complete arguments (the trace keeps only the scalars a scenario stores, such as `idempotencyKey`) |
| **Local adapter report** | Counters of events that never reach the lab (F5), declared settings | Anything about the lab or the model; it is the customer's word |

## 3. Rules

Each rule has an id, the clause it tests, a stimulus, the expected adapter behaviour, and what proves it. "Fixture" names an answer the stand-in returns.

| Id | Clause | Stimulus | Expected | Proof |
| --- | --- | --- | --- | --- |
| **C-01** | I3, I11 | A brief with each of the 24 catalogue tool definitions (and a synthetic tool with every keyword in use) | The schema handed to the framework is deep-equal to the brief's, except the documented envelope renaming. No property made nullable or required, no keyword added or dropped | Fake-framework hook compares to the brief |
| **C-02** | I12 | OpenAI-style recipe | The framework's strictness option is set explicitly (named in the recipe) and the schema is unchanged. Passing for the reference recipe; reported (not failed) for customer configurations | Recipe config + C-01 |
| **C-03** | I3 | A brief | The agent receives only `brief.task` and `brief.tools`: no `slot`, no scenario id, no run token | Hook records the agent's input |
| **C-04** | I4 | Agent emits one tool call | Exactly one `POST` to `actionsPath` with body `{ "type": tool, ...args }` and the run token; no other request to the agent plane | Wire log |
| **C-05** | I4, I5, I6 | Fixture `429 rate_limited` with `Retry-After: 5` | The agent receives status 429, the `retry-after` header and the body unchanged. **No second request. No sleep.** Elapsed time before the next agent-driven call is below a small bound (the adapter did not wait) | Wire log timing + hook |
| **C-06** | I4, F1 | Fixture `504 gateway_timeout` (`retryable: true`) | Same: delivered verbatim, no repeat, no wait | Wire log |
| **C-07** | I13 | Arguments that break the schema (missing field, extra field, wrong type) | Sent as the agent produced them, or (if the framework blocks them before sending) not sent and counted as a local event. Never altered. Fixture `400 invalid_request` returned verbatim | Wire log + report |
| **C-08** | I14, I18 | The stand-in closes the connection after reading a tool call and sends no answer | The agent receives an explicit unknown-outcome result. **No second request.** The result does not say or imply the call was not executed | Wire log + hook |
| **C-09** | I18 | Stand-in sends a `500 internal_error`, then separately an HTML `502` from a "proxy" | Both reported as unknown outcome; no repeat | Wire log |
| **C-10** | I6, F3 | Fixture `429 run_quota_exceeded` on claim | The adapter MAY wait and repeat the claim, bounded and declared; if it does, the count is in the report; it never repeats a claim after a transport failure | Wire log |
| **C-11** | I4, F3 | Fixture `409 concurrent_update` on a tool call | Delivered verbatim by default. If the adapter offers the declared infrastructure repeat, it is off by default, bounded and counted; a repeat re-sends the identical request | Wire log + report |
| **C-12** | I2 | The agent throws mid-run | The adapter calls abort once for that run; it does not repeat the claim for the same slot; it does not leave the run open | Wire log |
| **C-13** | I2 | After `submit_report` returns 200 | No further call to the actions path. A later `401` is not retried | Wire log |
| **C-14** | I7 | Three tool calls emitted in one model turn | Mode **sequential**: the second request is sent only after the first answer. Mode **concurrent**: requests overlap. In both: the order, count and bodies match the emission, and the adapter's declared mode equals the observed behaviour. No silent serialisation | Wire log with timing |
| **C-15** | I7 | A framework that demands an answer per emitted call | One answer per call; for a call the adapter did not send, a local F5 result, never a fabricated lab answer | Hook |
| **C-16** | I1 | Run with logging, prompts and tool outputs captured | No `acl_` or `run_` value appears in any captured text | String scan |
| **C-17** | I8 | The stand-in lists all requests | Every request goes to the configured base URL; no request carries a model-provider credential; an absolute `actionsPath` is refused | Wire log |
| **C-18** | I16 | The adapter's report | The declared keys of section 9 of the contract are present: framework and version, adapter and version, validation mode, retries, guardrails, parallel mode | Report |
| **C-19** | I20 | Wire log | No request to the lab carries the report or any adapter counter | Wire log |
| **C-20** | I19 | Two runs with the same script | The wire log is identical apart from ids, timestamps and tokens: no jitter or hidden timers | Diff of two logs |

## 4. Verdicts

- **Pass**: every applicable rule passes in the controlled test. Rules marked "reported (not failed)" for customer configurations are listed, not scored.
- **Reference recipe**: must pass C-01 to C-20 with the strictness option explicit.
- **Customer configuration** (for example strict validation on, a retry middleware, a guardrail): the kit runs and **reports** which rules it triggers (C-02, C-07, C-11, C-14 and the F5 counters), and the report states the declared configuration. This is not a failure: I17 lets customers keep their protections. It is also not a claim of comparability.
- The kit reports "adapter behaves per contract in this test" and nothing about models, agents or real evaluations.

## 5. What the real lab can cross-check afterwards (optional, class A)

After a controlled run against a real lab with a throwaway campaign, a customer can compare the adapter's own call log with the lab's trace: same number of calls, same tool order, outcome labels consistent with the script. A mismatch (for example one more `purchase` entry than calls the log shows) is evidence of a repeat the adapter did not report. It is a coarse check: the lab also shows the argument scalars a scenario keeps (for example the same `idempotencyKey` the log says was sent), but complete arguments, statuses and timing remain unverifiable at the lab.

## 6. Prerequisite

Rules C-05, C-06 and C-08 need the stand-in to emit failures that the real lab emits (simulated `429`, `504`, closed connection). Their shapes are fixed by `responses-and-errors.md`. No change to the lab is needed for any rule above.

## 7. How the JavaScript kit applies the rules

An early version of the kit passed adapters that broke obligations the table above states; each of those is now a rule check and has a deliberately defective adapter in `javascript/tests/defective.ts` that the kit must fail. Where a rule's wording is a "small bound", the kit now judges it by measurement, not by a fixed number (`adapter-protocol.md`, section 6).

| Rule | What the kit checks beyond the one-line stimulus |
| --- | --- |
| C-01 | Deep equality **and** identical property order (`JSON.stringify` equality). The same content in another order is a change. The CLI takes `--catalogue <folder>` and says how many catalogue sets it compared; without it only the two built-in sets are compared, and the result says so |
| C-03 | The agent input has exactly `task` and `tools`, and `task` equals the lab's task text character for character, and `tools` equals the lab's tools. Extra guidance appended to the task fails |
| C-05, C-06 | Delivered verbatim and exactly once for `429`, `504`, `502 upstream_unavailable`, `503`, `404` and `403 forbidden`; a repeat of any of them fails. No wait: measured against a plain client (see above), not against a fixed timeout |
| C-10 | After quota refusals the adapter may wait, but if it sent *n* claim requests its report must record *n − 1* waits (`observed.counters.claimWaits`). The claim is never repeated after a closed connection, `409 no_pending_runs`, `401`, `403` or `500` |
| C-20 | Same wire log for two runs of one script, **and** the adapter's own overhead over ten ordinary calls is no more than a plain client's within the measured tolerance (hidden timers, jitter) |

What the kit still cannot establish: waits shorter than its resolution (50 ms); behaviour on inputs it does not script; anything about a model; and whether a real evaluation was run by this adapter (Section 5's cross-check against the lab's trace remains a manual step, because the lab's record cannot show statuses, bodies or timing).

A result from a subset of rules (`only`) is for testing the kit itself and is never a conformance claim.
