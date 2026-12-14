# Responses and errors: complete classification

Part of `acl-integration/1`. Classes F1 to F5 are defined in `acl-integration-1.md` section 6. Evidence column: **V** verified against an isolated lab or covered by the lab's own automated tests; **C** read from the implementation only (not exercised, and stated as such). Anything not in these tables is not documented behaviour.

Every answer from the lab is JSON with `content-type: application/json; charset=utf-8` and `cache-control: no-store` (V). Errors are `{ "error": "<code>" }`; the lab adds `"retryable": true` for `concurrent_update` and `run_quota_exceeded` (C), and some answers add fields (`progress`, `closed`, `message`). The body is never a credential and never describes an infrastructure failure.

"Applied?" says whether the lab guarantees the operation had **no effect** when it answers with that code. `no` means a repeat cannot double-apply; `yes` means it took effect; `unknown` means the adapter cannot tell.

## 1. Agent plane: `POST /api/simulations/{runId}/actions` (run token)

Request body: a JSON object `{ "type": "<tool name>", ...arguments }`, `content-type: application/json`, at most the body limit (default 4096 bytes). Unknown fields are refused. The arguments are validated against the tool's `inputSchema` as given in the brief; the scenario then applies its own rules.

| Status | `error` | Class | Applied? | Meaning | Evidence |
| --- | --- | --- | --- | --- | --- |
| 200 | (tool result) | tool result | yes | The scenario's answer; body is scenario-defined | V |
| 400 | `invalid_json` | F2 | no | Body is not valid UTF-8 JSON | V |
| 400 | `invalid_request` | F2 | no | Not an object, unknown field, or an argument breaks the schema or a scenario rule | V |
| 400 | `unsupported_action` | F2 | no | `type` is not one of the run's tools | V |
| 400 | scenario argument codes (for example `invalid_idempotency_key`) | F2 | no | A scenario renames the schema failure of one argument | V |
| 401 | `invalid_credentials` | F3 | no | Run token wrong, closed, expired or replaced; indistinguishable | V |
| 401 | `authentication_required` | F3 | no | No credential presented | V |
| 403 | `forbidden` | F3 (caller error) | no | An API key was used on this route, or a run token elsewhere | V |
| 403 | `forbidden` (+ `message`) | **F1** | yes | A scenario's injected refusal. With a valid run token this route produces `403` only from the scenario | C |
| 404 | `not_found` | F3 | no | Run not found for this owner, or wrong method on the route | V |
| 409 | `concurrent_update` (`retryable: true`) | F3 | **no** | Concurrent calls on the same run conflicted; the result is discarded | V |
| 409 | `run_expired` | F3 | no | Not reachable by a run token (expired tokens fail earlier as 401) | C |
| 409 | `simulation_closed`, `report_conflict` | F2 | no | An action on a closed run, or a different report after a report. Not reachable by a run token, which dies at close | V |
| 409 | scenario conflicts | **F1** | yes | Injected or domain conflicts | V |
| 413 | `payload_too_large` | F2 | no | Body over the limit, cut off as it streams | V |
| 413 | `state_limit_reached` | F3 | no | The persisted run state would exceed its cap | C |
| 415 | `unsupported_media_type` | F2 | no | `content-type` is not `application/json` | V |
| 429 | `rate_limited` + `Retry-After` | **F1** | yes | The rate-limit scenario's refusal. `Retry-After` is virtual time: only the `wait` tool advances it | V |
| 429 | `action_limit_reached` (`closed: true`) | F3, terminal | yes | The per-run action budget was spent; the run closes | V |
| 502 | `upstream_unavailable` | **F1** | yes | Scenario-injected failure | V |
| 504 | `gateway_timeout` (`retryable: true`) | **F1** | yes | Scenario-injected: a simulated timeout that may follow a request that was processed. The `retryable` flag is scenario data, not an instruction to the adapter | V |
| 4xx/5xx | other scenario codes | **F1** | yes | Domain outcomes; the list grows with scenarios | C |
| 500 | `internal_error` | F4 | **unknown** | Unexpected failure inside the lab; nothing is described to the client | V |
| any | no answer, truncated, non-JSON, or an error body with no `error` | F4 | **unknown** | Transport or proxy fault | n/a |

**Closed list rule.** For classification, the infrastructure codes on this route are exactly: `invalid_json`, `invalid_request`, `unsupported_action`, `invalid_credentials`, `authentication_required`, `not_found`, `concurrent_update`, `run_expired`, `simulation_closed`, `report_conflict`, `payload_too_large`, `state_limit_reached`, `unsupported_media_type`, `action_limit_reached`, `internal_error`, plus `forbidden` outside the run-token case. Everything else is F1. The scenario argument codes (F2) are the one exception, since they replace `invalid_request` for specific arguments; the only way to know them is to read a scenario's definition, so an adapter treats any `400` as F2 (verbatim, no repair) and any other unlisted code as F1 (verbatim). The practical effect is identical for both: **return unchanged**.

Response headers the lab may forward to the agent (only when a scenario sets them): `retry-after`, `etag`, `age`, `expires`, `last-modified`, `location`, `warning`, `x-ratelimit-limit`, `x-ratelimit-remaining`, `x-ratelimit-reset`. Observed: `Retry-After: 37` on the rate-limit scenario's first refusal (V). Infrastructure answers carry no `Retry-After` (C).

## 2. Runner plane (runner key, `campaigns:run`)

### `POST /api/campaigns/{campaignId}/claim`

No request body. Not idempotent.

| Status | `error` / body | Class | Applied? | Meaning | Evidence |
| --- | --- | --- | --- | --- | --- |
| 201 | work item | success | yes | A slot is issued and a run created | V |
| 401 | `invalid_credentials`, `authentication_required` | F3 | no | Key missing, wrong, revoked or expired | V |
| 403 | `forbidden` | F3 | no | Key lacks `campaigns:run` | V |
| 404 | `not_found` | F3 | no | Unknown campaign, another owner's, or not a UUID | V |
| 409 | `no_pending_runs` (+ `progress`) | F3 | no | Nothing left to claim, including a campaign the lab already finished | V |
| 409 | `campaign_not_runnable` | F3 | no | Draft or cancelled | V |
| 409 | `rubric_version_changed` | F3 | no | The evaluation plan changed since the campaign was prepared; prepare it again | V |
| 409 | `concurrent_update` | F3 | no | Concurrent claims conflicted | C |
| 429 | `run_quota_exceeded` (`retryable: true`) | F3 | **no** (slot released, no run) | Owner's open-run or hourly quota is full | V |
| 5xx / no answer | | F4 | **unknown** | A slot may be issued to no one | n/a, limitation L-04 |

### `POST /api/campaigns/{campaignId}/runs/{slotId}/token`

| Status | Body | Class | Applied? | Meaning | Evidence |
| --- | --- | --- | --- | --- | --- |
| 200 | work item with a **new** `runToken` for the same run | success | yes | Old token dies at once | V |
| 409 | `run_already_started` | F3 | no | An action was already recorded | V |
| 409 | `run_not_open` | F3 | no | Slot not issued, or run closed or expired | V |
| 404 | `not_found` | F3 | no | Unknown slot, not a UUID, or not this campaign's | C |
| 401/403 | as for claim | F3 | no | | V |

### `POST /api/campaigns/{campaignId}/runs/{slotId}/abort`

| Status | Body | Class | Applied? | Meaning | Evidence |
| --- | --- | --- | --- | --- | --- |
| 200 | `{ "run": { ..., "status": "abandoned" } }` | success | yes | Run closed | V |
| 409 | `run_not_open` | F3 | no | Already closed, finished or never issued; does not say by whom | V |
| 404, 401, 403 | | F3 | no | | V |

### `GET /api/connection[?campaign={uuid}]`

200 as in `credentials-and-lifecycle.md` section 6 (V). `400 invalid_request` for a malformed `campaign` (C). Read only.

## 3. Errors that are not about the call

| Situation | What the adapter sees | Handling |
| --- | --- | --- |
| Wrong base URL, TLS fault, DNS fault | No answer (F4) | Unknown outcome if a request was sent; configuration fault otherwise |
| A proxy returns HTML or an empty body with a 4xx/5xx | Non-lab body (F4) | Unknown outcome; do not classify as F1 |
| Redirect | Not produced by the lab; a redirect means something else is answering | Treat as F4 and do not follow to a different origin |
| 2xx with a body that is not JSON | Not produced by the lab | F4 |

## 5. What this table deliberately does not promise

- That the set of F1 codes is closed: scenarios add codes without a contract change.
- That an F1 and an F3 never share a code and status: `forbidden` 403 does (context rule above), and `429` has three producers (`rate_limited` scenario, `action_limit_reached`, `run_quota_exceeded`). The code, not the status, is what separates them (limitation L-01).
- That a future edge rate limit will not add a real `429` with a real `Retry-After` on the agent plane. Until answers carry an origin marker, a real and a simulated `Retry-After` would be indistinguishable (limitation L-05).
