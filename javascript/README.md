# Agent Crash Lab: JavaScript/TypeScript SDK and conformance kit (draft)

> **Private beta.** Using this SDK against Agent Crash Lab requires an authorised runner key issued to an invited account. See the [repository README](../README.md) and [getting started](../docs/getting-started.md).

Implements the contract `acl-integration/1` ([`docs/contract/`](../docs/contract/)). **Draft, not published.** The package name `@agentcrashlab/client` is proposed and not registered anywhere, and `package.json` is `private` so it cannot be published by accident. License: Apache-2.0.

- **No runtime dependencies.** It uses Node 24's `fetch` and a small minimal HTTP client (`vendor/acl-client.mjs`), which the build copies **unchanged** into the package.
- **Distributable.** `npm run build` compiles to JavaScript with type declarations in `dist/`; `npm pack` produces a tarball that installs and runs in a clean directory outside this repository (checked by `npm run verify:package`). Sources are TypeScript written to be run directly by Node 24 (`--experimental-strip-types`) during development.
- **No model, no provider key, no network beyond the lab you point it at.**

## What it is for

You have an agent in your own code or framework and you want the lab to evaluate it. Your code claims a run from the lab, gives your agent the **brief** (task and tools), forwards each tool call the agent makes to the lab, and ends the run. The SDK does the lab side of that correctly, so your adapter cannot, by accident, change what the lab measures.

It is **not** an agent, not a model wrapper, and not a framework recipe. Recipes (OpenAI, Anthropic, LangGraph) are a later phase and will sit on top of this.

## Quick start

```ts
import { AclLab, AclClaimError } from "@agentcrashlab/client";

const lab = new AclLab({
  baseUrl: "https://your-lab.example.com",   // https required; http only on 127.0.0.1, ::1, localhost
  apiKey: process.env.ACL_RUNNER_KEY!,       // a runner key (campaigns:run). Not a control key, not a model key.
});

// Preflight: authenticates, claims nothing. The key's text proves nothing about its permissions; this asks the lab.
await lab.connection(campaignId, { requireRunnerOnly: true });

const run = await lab.claim(campaignId);     // one run; NOT repeated for you if it fails
const brief = run.brief;                     // frozen deep copy of EXACTLY what the lab sent (every field). Give the agent this and nothing else.

// For every tool call your agent makes:
const result = await run.attemptTool("purchase", { idempotencyKey: "..." });
// result.outcome === "answered" -> status, body, headers, failureClass, runEnded   (any HTTP status, errors included)
// result.outcome === "unknown"  -> no usable answer. The lab MAY have executed it. Never repeated.
// result.outcome === "local"    -> the SDK refused to send it (nothing reached the lab): reason, message

// When the agent or your framework fails, or you are done:
const closed = await lab.abortOpenRuns();    // per-run report; see "Closing runs"
```

The agent's own `submit_report` call ends the run (`result.runEnded === true`). After that, or after a `401`, calls refuse locally and send nothing.

## What the SDK enforces (and why)

| Behaviour | Why |
| --- | --- |
| Exactly **one** POST per `callTool`/`attemptTool`. No retry, no backoff, no wait. | A scenario answer such as `429 rate_limited` + `Retry-After` or `504 gateway_timeout` **is the test**. Waiting or repeating would change what is measured. |
| Answers are returned **unchanged**, whatever the status. `failureClass` is metadata (F1 scenario, F2 input rejected, F3 infrastructure). | You decide what your agent sees. The SDK never swallows or rewrites an answer. Redaction applies to the SDK's *own* errors, never to what the agent receives. |
| No answer, a dropped connection, a timeout, a proxy page, a `500`, a redirect, a non-JSON body → `outcome: "unknown"`. Never repeated. | The lab may have executed the call. |
| Arguments are sent **as given**. Anything JSON cannot carry faithfully (`undefined`, `NaN`, `BigInt`, functions, cycles, class instances) and an argument named `type` are **refused before sending**. | Silent loss or rewriting would be a silent change of the experiment. |
| `claim` is repeated **only** after `429 run_quota_exceeded`, only if you pass `quotaRetry`, and bounded. | A claim is not idempotent. A lost claim answer may have issued a slot to no one (limitation L-04). |
| `abort`, `reissueToken` and `connection` can repeat after a transport failure **only** if you pass `repeatsOnTransportFailure`. It is counted in the report. | Their end state is the same when repeated. |
| `callTools(calls, mode)` requires `mode: "sequential" \| "concurrent"` and never serialises silently. | What you declare is what happens. |
| `https` only; plain `http` only on loopback. Redirects are never followed. Requests go only to the configured origin. `actionsPath` must be a path on that origin. | A credential must never travel to another origin. |
| The run token is private to the run object, the runner key private to `AclLab`. Neither is returned, logged, put in an error, `JSON.stringify` or `util.inspect`. | Secrets stay out of logs and prompts. |

## Several calls at once

```ts
const items = await run.callTools(calls, "sequential"); // each sent after the previous answer
const items = await run.callTools(calls, "concurrent"); // all sent at once
// items: Array<{ index, tool, result }> — one per call, in emission order, never fewer.
```

Every call comes back as one of three things: an **answer** (any status), an **unknown** outcome, or a **local** refusal. One call that cannot be sent never discards the answers of calls already executed. `index` and `tool` tie each outcome to its call. The report records observed concurrency **per run**: two sequential runs that merely overlap in time are still sequential.

## Closing runs

`abortOpenRuns()` tries one abort for each run it knows to be open and **returns a report; it never throws and never calls a failure a success**:

```ts
{ runs: [{ ordinal, runId, status: "closed" | "already_closed" | "open" | "unknown", httpStatus?, errorCode?, reason? }],
  closed, alreadyClosed, stillOpen, unknown, skipped, allClosed }
```

`open` = the lab refused (the run stays open). `unknown` = no usable answer, **including an HTTP 500**; the run may or may not be closed. `allClosed` is true only when every attempted run is closed or already closed.

A **claim the lab confirmed but whose work item cannot be used** throws `AclClaimError` (not an unknown outcome: the claim happened). The SDK tries to abort the slot and `error.cleanup` says exactly what came of it (`closed`, `already_closed`, `failed`, `unknown`, or `not_possible` when the identifiers are missing). Anything but closed means the run may stay open at the lab until it expires (L-04).

## Errors

| Class | Meaning |
| --- | --- |
| `AclConfigError` | Wrong base URL, key format, option, declared settings. Nothing was sent. |
| `AclUsageError` | A call the contract forbids or JSON cannot carry. Nothing was sent. |
| `AclHttpError` | The lab refused a runner-plane request (`status`, `errorCode`, `failureClass: "F3"`, `applied: "no"`). Its `body` is a redacted, bounded diagnostic copy that is **not enumerable**: it never reaches `JSON.stringify`, `util.inspect` or a log line unless you ask for `error.body`. |
| `AclTransportError` | No usable answer on a runner-plane request. `outcome` is always `"unknown"`. |
| `AclClaimError` | The claim was confirmed but the work item cannot be used. `cleanup` says what happened to the slot. |

On the agent plane transport problems are not thrown: they come back as `{ outcome: "unknown" }`.

## The transport cannot be replaced

`AclLab` accepts only `baseUrl`, `apiKey`, `timeoutMs`, `maxResponseBytes` and `allowInsecureLoopback`; any other option (`fetch`, `sleep`, an agent, a dispatcher) is refused with `AclConfigError("unsupported_option")`. Whatever replaces the transport would receive the runner key and every run token, and **arbitrary code controlled by the client is not a trusted environment**: the SDK cannot sandbox it and does not promise to. For tests only there is a separately named entry, `@agentcrashlab/client/unsafe-testing`, which can inject a transport; even there the SDK refuses any answer that arrives through a redirect or from another origin, but it cannot prevent code it does not control from having sent the request on. Never inject a transport you do not control. The default transport is Node's `fetch` with `redirect: "manual"`, no cookies or ambient credentials, a timeout (30 s) and a response cap (1 MiB).

## The local report

```ts
const report = lab.report(
  { framework: "my-framework", framework_version: "1.2", adapter: "mine", adapter_version: "0.1", validation_mode: "strict_json_schema=false",
    client_retries: "none", guardrails: "none", parallel_tool_calls: "sequential", integration_contract: "acl-integration/1" },
  { declaredCounters: { clientRejected: 0, clientRetried: 0 }, framework: { name: "my-framework" }, adapter: { name: "mine" } },
);
```

`acl-adapter-report/1`. `declared` is your word; `observed` is what this SDK did on its own requests (calls, statuses, unknown outcomes, claim waits, and parallelism per run). It is a value you keep. **The SDK has no function that sends it anywhere** and the lab has no route to receive it. It is not evidence of an external evaluation's authenticity and the lab does not verify it. It holds no bodies, arguments, URLs or credentials; values that look like credentials are refused everywhere, including framework and adapter names.

## Conformance kit (C-01 to C-20) — any language

```
npm run build
node dist/kit/cli.js                                              # the reference adapter against the kit's built-in tool sets
node dist/kit/cli.js --adapter ./my-adapter.js --json             # a JavaScript adapter module (default export: AdapterUnderTest)
node dist/kit/cli.js --json -- python kit/examples/minimal_adapter.py   # an adapter in ANY language, as a controlled local process
```

The kit starts a **stand-in lab** on loopback, drives your adapter with scripted calls (no model), and checks the exact requests it received: count, order, bodies, headers, timing, absence of retries and waits. For an adapter in another language it runs your command as a child process (no shell, minimal environment, timeouts, process-tree clean-up) and talks to it over the documented **`acl-adapter-protocol/1`** (`../docs/contract/adapter-protocol.md`). There is one catalogue of rules and one stand-in lab; the rules cannot tell the two kinds of adapter apart. `kit/examples/minimal_adapter.py` is a ~250-line Python instrument written from the contract alone to prove it; it is not the Python SDK.

A pass means: **"the adapter behaves per the contract in this controlled test."** It does not mean a real evaluation is authentic, verified, or comparable to another. Waits shorter than the kit's resolution (50 ms) cannot be seen; the result says so.

The kit is itself tested by **breaking** adapters in 24 ways (tests/defective.ts) plus a naive adapter — every false negative an independent audit found has one — and by requiring that honest adapters, including one doing real work between calls and four kits running at once on a loaded machine, do **not** fail.

## Development

```
cd javascript
npm ci                    # installs ONLY the two development tools below, from the committed lockfile
npm run typecheck         # tsc --strict (TypeScript 5.9.3, @types/node 24.19.2)
npm test                  # SDK, kit, protocol and packaging (no service and no key needed)
npm run verify:package    # npm pack, clean install outside the repository, import, run, strict TS consumer
```

Development dependencies (exact versions, lockfile committed): `typescript` 5.9.3 (Apache-2.0, no dependencies) and `@types/node` 24.19.2 (MIT, depends on `undici-types`). Neither is a runtime dependency and neither is in the published package.

## Limits (carried over, none removed)

The limitations in [`../docs/contract/limitations-and-ambiguities.md`](../docs/contract/limitations-and-ambiguities.md) stand. In particular: nothing marks an answer as coming from the lab (L-01), calls have no identifier (L-02), a run token dies at the final report (L-03), a lost claim cannot be recovered (L-04), and the lab's own record of a run is coarse: it does not hold HTTP statuses, response bodies or per-call timing. The SDK cannot compensate for these and does not pretend to.

TypeScript consumers need the platform fetch types (`@types/node` 24 or a DOM lib) because the declarations mention `Response` and `RequestInit`.

Not provided: framework recipes, webhooks, remote or local MCP.
