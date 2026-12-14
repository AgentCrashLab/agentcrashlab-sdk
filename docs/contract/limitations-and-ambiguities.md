# Limitations and open ambiguities

Part of `acl-integration/1`. This is what an integrator needs to know about where the contract cannot protect you. Identifiers are stable and therefore not contiguous. Nothing here is a promise of future change.

## 1. What the gaps cost

Every rule of the contract can be met by adapter behaviour alone: never repeat a call, never wait on the agent plane, report unknown outcomes as unknown. The cost of that safety is that **transport failures cannot be recovered** (the adapter can only report them) and that **the origin of an answer cannot be authenticated** (L-01 to L-04).

## 2. Gaps that affect safety and reliability

| Id | Limitation | What it means for you |
| --- | --- | --- |
| **L-01** | **Answers carry no marker of their origin.** Scenario outcomes and infrastructure answers use the same statuses and sometimes the same code: `403 forbidden` can be a scenario outcome or a wrong credential, and `429` has three producers (`rate_limited`, `action_limit_reached`, `run_quota_exceeded`). The contract classifies by route, credential and a closed list of codes (`responses-and-errors.md`). | A proxy or other intermediary that produces a look-alike answer cannot be told apart from the service. Do not treat an answer as authenticated evidence of what the service did. |
| **L-02** | **Calls on the agent plane have no identifier.** A repeated call is a new call: it is recorded again, consumes the action budget and can change the evaluation. | After a transport failure you cannot safely repeat a call. The SDKs never do; a failure is reported as an unknown outcome. |
| **L-03** | **After a run closes its token stops working.** A repeated final report therefore gets `401`. | After a lost answer to the final report you cannot tell "applied", "never applied" and "expired" apart. |
| **L-04** | **Claim is not idempotent, and a runner key cannot recover a lost claim.** If the answer is lost, a run may have been issued to no one; a token re-issue needs a slot id that you only have from the claim answer. | The run is released when it expires (3600 s by default) if it never started. The SDKs report an unknown outcome and do not repeat the claim. |
| **L-13** | **Intermediaries.** A CDN, reverse proxy or corporate proxy can return HTML or empty 5xx bodies, rewrite headers or cache. | Any answer that is not a JSON body of the service is an unknown outcome (class F4). |

## 3. Ambiguities and behaviours to be aware of

| Id | Item | Detail and handling |
| --- | --- | --- |
| **L-05** | A real `429` with a real `Retry-After` on the agent plane | The service does not currently add one. If an edge or per-address limit were ever enabled in front of the agent plane, a real limit and a simulated `rate_limited` would look the same (see L-01). Never wait on the agent plane. |
| **L-06** | Expiry looks like `401` | Expired, closed, replaced and wrong run tokens are all `401 invalid_credentials`. Adapters stop on any `401` and report the run as ended. |
| **L-08** | No contract version on the wire | No header or route says which contract the service implements, so a client cannot fail early. |
| **L-10** | The claim answer includes `slot.scenarioId` | Do not forward the work item to the agent: give it only `brief` (obligations I2 and I3, rule C-03). |
| **L-11** | Limits are operator-configurable | Action budget (25 by default), body size (4096 bytes), run lifetime (3600 s) and quotas (10 open runs, 60 per hour) can differ per deployment. Do not hard-code them (`versioning.md`). |
| **L-12** | `Retry-After` in a rate-limit scenario is virtual time | A real wait would not change the answer and would hide behaviour: never wait on the agent plane. |
| **L-14** | Parallel calls on one run | Concurrent calls are applied one at a time; heavy concurrency can yield `409 concurrent_update` (not applied). Kit rule C-14 checks the adapter's declaration, not the service's behaviour under load. |
| **L-17** | Model providers' own tool-schema handling | How individual providers treat some schema keywords (for example `pattern` and `additionalProperties`) was not tested here. Test with the provider you use. |
| **L-19** | Examples are scripted, not agents | They play a fixed sequence to show the protocol; a real agent chooses its own calls and arguments. |

## 4. What this documentation does not cover

Anything outside the runner and agent routes: the web workspace, how evaluations are prepared and read, scenario contents, deployment, and any specific framework.
