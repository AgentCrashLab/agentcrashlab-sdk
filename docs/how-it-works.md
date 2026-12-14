# How it works

## Two planes, two credentials

| Plane | Used by | Credential | Routes the SDK uses |
| --- | --- | --- | --- |
| Runner | your adapter, to start and close runs | runner key `acl_…` with only `campaigns:run`, header `X-ACL-Api-Key` | `GET /api/connection`, `POST /api/campaigns/{id}/claim`, `POST /api/campaigns/{id}/runs/{slot}/token`, `POST /api/campaigns/{id}/runs/{slot}/abort` |
| Agent | your agent's tool calls, one run | run token `run_…` returned by the claim, header `X-ACL-Run-Token` | `POST /api/simulations/{runId}/actions` |

The runner key is never sent on the agent plane, and the run token never on the runner plane. A key with any other scope is refused by `connection(..., require_runner_only=True)`.

## Lifecycle of a run

```
claim ──> work item { slot, run { id, runToken, expiresAt, actionsPath }, brief { task, tools[] } }
  │
  │  your agent gets ONLY the brief
  ▼
tool calls (one POST each, answers returned unchanged) ──> the agent's own submit_report ends the run
  ├─ action budget reached  ──> 429 action_limit_reached, run closes
  ├─ run expires            ──> the run token stops working (401)
  └─ your code aborts       ──> run closes as abandoned
```

Defaults you should not rely on, because the operator can change them: a run lives about an hour, an agent has about 25 actions before the final report, and a request body is limited to a few kilobytes.

## What each call can return

Every tool call comes back as exactly one of three things:

| Result | Meaning |
| --- | --- |
| **answered** | The lab answered. Any HTTP status, errors included. `failure_class` is metadata (scenario failure, input rejected, infrastructure). |
| **unknown** | No usable answer (dropped connection, timeout, proxy page, a `500`, a redirect, a non-JSON body). The lab may have executed the call. **It is never repeated.** |
| **local** | The SDK refused to send it (for example an argument JSON cannot carry faithfully). Nothing reached the lab. |

After the agent's `submit_report` is accepted, or after a `401`, further calls are refused locally and send nothing.

## What the SDK sends, and never sends

It sends only to the origin you configured, over `https` (plain `http` only to loopback), without following redirects, without cookies, proxies or ambient credentials, with a timeout and a response size cap. The key and the run token are not returned by any property, `repr`, error, log line or local report. The local report (`acl-adapter-report/1`) describes what **you declared** next to what the SDK **observed on its own requests**; no function in the SDK sends it anywhere, and the service does not verify it.

## Errors

All SDK errors derive from one base class (`AclSdkError` in Python and JavaScript) with a stable `code` that is safe to log: `AclConfigError` and `AclUsageError` (nothing was sent), `AclHttpError` (the lab refused a runner-plane request; its body is a redacted, non-enumerable diagnostic copy), `AclTransportError` (outcome unknown) and `AclClaimError` (the claim was confirmed but the work item cannot be used; `cleanup` says what happened to the slot).

## The contract

The full, language-neutral contract (obligations, failure classes, error table, OpenAPI description of the runner and agent routes) is in [`contract/`](contract/). The SDKs implement it; so can any other client.
