# Credentials, permissions, expiry and lifecycle

Part of `acl-integration/1`. "Verified" means observed against an isolated lab; "code only" means read from the implementation and not exercised.

## 1. Credential kinds an adapter meets

| Credential | Format | Plane | Obtained how | Stored by the lab as | Lifetime |
| --- | --- | --- | --- | --- | --- |
| **Runner key** | `acl_` + 43 URL-safe base64 characters (32 random bytes) | Runner | Issued from the customer's workspace (Integrations or Connect), shown once, or by the operator's CLI with `--role runner` | SHA-256 hash only | The workspace issues it for 1 to 720 hours (default 24); the operator CLI defaults to 30 days; revocable at any time |
| **Run token** | `run_` + 43 characters | Agent | Returned by a claim, or by a token re-issue; never obtainable otherwise | SHA-256 hash only | Until the run closes or expires (default 3600 s), whichever is first; replaced by a re-issue |
| Customer API key / session | `acl_...` with product scopes / `ses_...` cookie | Control | Operator or workspace | hash only | Outside this contract |

Both header spellings work for both credentials: `X-ACL-Api-Key: acl_...` or `Authorization: Bearer acl_...`; `X-ACL-Run-Token: run_...` or `Authorization: Bearer run_...` (the prefix, `acl_` or `run_`, selects which). The canonical spelling used in this contract is the `X-ACL-*` header. Credentials longer than 200 characters are refused. A credential that is present and wrong is final: the request fails with 401 and never falls back to anything else (verified: a wrong run token gives `401 invalid_credentials`).

The proxy header `oai-authenticated-user-id` authenticates **nobody** in the portable build and is never part of this contract.

## 2. Scopes relevant to adapters

| Scope | Holder | Allows | Does not allow |
| --- | --- | --- | --- |
| `campaigns:run` | Runner key | Claim a run, re-issue a lost run token, abort a run, `GET /api/connection` | Read any campaign, result, score or trace (verified: `GET /api/campaigns/{id}` with a runner key gives `403 forbidden`); create anything |
| (run token) | Agent | `POST /api/simulations/{runId}/actions` for exactly its run | Everything else: a run token on any other route is `403 forbidden` (verified); on a different run it is `401 invalid_credentials` |

An API key on the actions route is `403 forbidden` (verified): keys never act inside a run. A customer key (control scopes) is `403` on claim (verified). An adapter MUST be configured with a runner key only (I1).

## 3. Expiry and revocation (observed behaviour)

| Event | What the adapter sees | Verified |
| --- | --- | --- |
| Run token wrong, or run closed, or run expired, or token replaced by a re-issue | `401 invalid_credentials`, identical in every case | yes (`wrong token`, `old token after reissue`, `repeat submit with run token`, `expired run, run token`) |
| Runner key expired or revoked | `401 invalid_credentials` on the next call | yes (`expired runner key`); revocation by code (one query) |
| No credential at all | `401 authentication_required` | yes |
| Run expired, asking for a token re-issue | `409 run_not_open` | yes |
| `409 run_expired` | Only reachable by a principal that is not a run token (a run token is refused earlier, as `401`) | code only |

Consequences for adapters: after a `401` on the actions route the adapter cannot tell *closed*, *expired*, *replaced* and *wrong* apart. It MUST NOT retry, and it reports the run as ended (limitation L-03/L-06).

## 4. Lifecycle of a campaign slot and its run

A campaign is a plan of **slots** (one per scenario and repetition). The runner plane moves slots; the agent plane moves a run.

```
slot: pending --claim--> issued --(run closes)--> evaluated        (campaign cancelled: cancelled)
                           |  \--(expired, never started)--> pending again, a limited number of times
                           |  \--(expired or aborted, started)--> abandoned
campaign: draft -> ready -> running -> completed | partial | failed   (or cancelled)
```

Facts the adapter relies on:
- The first claim on a `ready` campaign starts it. Claims take the lowest-numbered pending slot; two concurrent claims never receive the same slot.
- A claim returns **201** with the work item. With nothing left it returns `409 no_pending_runs` (also when the lab has already finished the campaign by itself). A campaign that is not runnable (draft, cancelled) returns `409 campaign_not_runnable`.
- The run quota is per owner: at most 10 open runs and 60 created per rolling hour by default (operator-configurable). Over it, claim returns `429 run_quota_exceeded` with `retryable: true`, **the slot goes back to the queue and no run is created** (the slot is released before the refusal).
- A run lives 3600 s by default (operator-configurable 60 to 86400). The agent has at most **25 actions** by default (configurable 1 to 500) besides the final report; the next call answers `429 action_limit_reached` with `closed: true` and the run closes (verified at the 26th call).
- Body size limit: 4096 bytes by default (configurable 256 to 65536); larger is `413 payload_too_large` (verified). Adapters MUST NOT assume these numbers: they are lab limits that an operator may change.
- A token re-issue is allowed only while `issued`, open and **no action has been recorded**; afterwards `409 run_already_started` (verified). A re-issue returns **200** and a work item for the same run with a new token; the old token dies at once (verified).
- Abort (runner) closes an issued run and the slot becomes `abandoned`. A second abort answers `409 run_not_open` (verified).
- The run closes when the agent's `submit_report` is accepted (200), when the action budget is reached, when the run expires, or when aborted. Closing kills the run token at the same moment.
- A report repeated with identical content after the run closed answers `200 { replay: true }`, but **only to a principal that can still authenticate** (the console). A run token is dead by then, so the adapter receives `401` (verified). Do not design retry logic around the replay.

## 5. The work item

```json
{
  "campaignId": "<uuid>",
  "slot": { "id": "<uuid>", "seq": 1, "scenarioId": "<scenario id>", "repetition": 1, "attempt": 0 },
  "run":  { "id": "<uuid>", "runToken": "run_...", "expiresAt": 1796000000000,
            "actionsPath": "/api/simulations/<run id>/actions", "tokenHeader": "X-ACL-Run-Token" },
  "brief": { "task": "...", "tools": [ { "name": "...", "description": "...", "inputSchema": { } } ] }
}
```

Verified: the response has exactly the keys `campaignId`, `slot`, `run`, `brief`; `run` has `id`, `runToken`, `expiresAt`, `actionsPath`, `tokenHeader`. `slot.scenarioId` names the scenario. It is a **control-plane field**: the adapter MUST NOT pass it to the agent (limitation L-10). `actionsPath` is a path on the same origin; adapters MUST join it to the configured base URL and MUST NOT follow an absolute URL (the lab never sends one). `expiresAt` is milliseconds since the epoch on the lab's clock.

## 6. Preflight

`GET /api/connection[?campaign=<uuid>]` with a runner key answers (verified) `{ authenticated, kind, scopes, canRunCampaigns, canReadResults, campaign: { visible, status, waiting, assigned, evaluated, total, canClaimNow } }`. It claims nothing and changes nothing. With a runner-only key `canReadResults` is `false` and the campaign block still reports counts. It is the only supported check before spending a claim.
