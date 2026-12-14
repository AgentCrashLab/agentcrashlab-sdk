# Versioning and compatibility policy

Part of `acl-integration/1`. A proposal for approval; nothing here is enforced by code today.

## 1. What is versioned

| Thing | Identifier | Where it lives |
| --- | --- | --- |
| The contract (rules I1 to I20, failure classes, conformance rules) | `acl-integration/<MAJOR>` | These documents |
| The document set's revision | `<MAJOR>.<MINOR>.<PATCH>[-draft.N]`, currently `1.0.0-draft.0` | `openapi.json` `info.version` and the heading of each document |
| The wire protocol | **Not versioned today**: no route, header or field carries a version (limitation L-08). The service is the source of truth | The service |
| The local report | `acl-adapter-report/<MAJOR>` | Section 10 of the contract |
| Adapters and SDKs (future) | Their own semver, plus the contract id they implement | Package metadata, and the adapter's declared configuration (`integration_contract`) |

Contract version and wire protocol are **separate**: the contract says what adapters do with the protocol; the protocol is whatever the lab implements. A lab change that keeps every documented route, header, field and code valid does not change the contract version.

## 2. Rules for changes

| Change | Version effect | Examples |
| --- | --- | --- |
| Clarification, typo, extra example, extra evidence | patch | A new example |
| New optional behaviour, a new optional response field, a new error code **in an existing class**, a new scenario's codes | minor | A new F1 code needs no change at all, because unknown agent-plane codes are F1 by rule |
| A new route that adapters may ignore | minor | A future contracts-discovery route |
| Any rule that makes a previously conformant adapter non-conformant, a removed or renamed route, header, field or code that the contract documents, a change of credential format or of the lifecycle state machine, a change of the class an existing code belongs to | **major** (`acl-integration/2`) | Making a transport repeat mandatory for some call |
| A change of the meaning of "observed" versus "declared" | major | |

An adapter MUST ignore unknown response fields and MUST NOT fail on an unknown error code on the agent plane (treat it as F1, return it unchanged). On the runner plane an unknown code is F3: stop and report.

## 3. Compatibility commitments (proposed)

- Within a major version, the documented routes, headers, field names, credential prefixes (`acl_`, `run_`) and the failure classes keep their meaning.
- The lab may add fields to responses, new scenarios (with new codes), new optional request headers and new routes.
- **Limits are not part of the contract**: body size, action budget, run lifetime, quotas and rates are operator-configurable and can change at any time. Adapters read them from behaviour, not from constants.
- A deprecation is announced in these documents for at least one beta cycle (the length is decided by the Agent Crash Lab team; 90 days is proposed) before a major version drops it. The lab continues to serve a deprecated major for the same period.
- Scenario content and how runs are evaluated are outside this contract.

## 4. How an adapter or customer states the contract version

Until the lab exposes a version, the only mechanism is declared configuration: the agent version's `integration_contract` setting (`acl-integration/1`) and the adapter name and version. This is a customer's statement (class B), never verified (limitation L-08). A proposed later, additive change is a read-only discovery route listing the contract ids a lab accepts; it is **not** part of this contract version.

## 5. Documentation and tests as part of compatibility

- Each document revision is verified against the lab before it is published.
- The kit implements `conformance-rules.md`; its versions follow the contract's major.
- Examples in `examples/` are re-run against the lab on every document revision,; a failing example blocks the revision.
