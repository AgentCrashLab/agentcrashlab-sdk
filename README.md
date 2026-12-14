# Agent Crash Lab SDK

Client libraries for **[Agent Crash Lab](https://acl-production.agentcrashlab.workers.dev/welcome)** (ACL): run your own AI agent through controlled, simulated failures and get a measurable, repeatable evaluation of what it did.

> **Private beta.** Agent Crash Lab is in private beta, by invitation. **Using these SDKs against the service requires an authorised access key** issued to your account. Without one, every request is refused with `401`. Registration is not open. You can [request beta access](https://acl-production.agentcrashlab.workers.dev/signup).
>
> **Not published to npm or PyPI yet.** Install from this repository (see below). Package names and versions are drafts and may change before a first release.

## What this is

A developer's agent runs on **your** infrastructure, with **your** model and keys. ACL never runs your code and never sees your model credentials. For each evaluation run your code:

1. **claims** a run from a campaign you prepared in your ACL workspace and receives a *brief* (a task and a set of tools);
2. gives your agent the brief, and forwards **every tool call it makes** to the lab, unchanged;
3. lets the agent finish with its own `submit_report` call.

The lab simulates the tools, including failures such as a payment that succeeds but answers with an HTTP 504, and scores what the agent did from the calls it observed. The SDK does the lab side of that exchange correctly, so your adapter cannot, by accident, change what is being measured.

These SDKs are **not** an agent, not a model wrapper and not a framework recipe. They contain **no evaluation logic and no scoring**: scenarios, simulated tools and rubrics live on the service.

## What the SDKs guarantee

- **One request per tool call.** No retry, no backoff, no waiting. A scenario answer such as `429` with `Retry-After`, or `504`, *is* the test.
- **Answers returned unchanged**, whatever the HTTP status.
- **No silent changes.** Arguments are sent as given; values JSON cannot carry faithfully are refused locally before anything is sent.
- **Unknown outcomes are not guessed.** No usable answer means `unknown`, and the call is never repeated: the lab may have executed it.
- **Your keys stay out of logs.** The runner key and run token are kept out of `repr`/`str`, errors, reports and logs. Plain `http` is accepted only for loopback addresses, redirects are never followed, and requests go only to the origin you configured.
- **No runtime dependencies.** Python: standard library only (3.11+). JavaScript: Node 24+ built-ins only.

## Requirements

| | |
| --- | --- |
| Access | An invited ACL account and a **runner key** (an `acl_…` key with only the `campaigns:run` scope), issued from your workspace |
| A prepared campaign | Created and marked ready in your workspace; you pass its id to the SDK |
| Python | 3.11 or newer |
| JavaScript | Node.js 24 or newer |

## Quick start

Set three environment variables (never commit the key):

```bash
export ACL_BASE_URL=https://<your lab>     # https required; http only on 127.0.0.1 / localhost
export ACL_RUNNER_KEY=acl_...
export ACL_CAMPAIGN_ID=<campaign id>
```

**Python**

```bash
cd python && python -m pip install .
python ../examples/python/quickstart.py
```

```python
import os
from agentcrashlab import AclLab, AnsweredResult

lab = AclLab(base_url=os.environ["ACL_BASE_URL"], api_key=os.environ["ACL_RUNNER_KEY"])
campaign = os.environ["ACL_CAMPAIGN_ID"]
lab.connection(campaign, require_runner_only=True)   # preflight: asks the lab what this key may do; claims nothing
run = lab.claim(campaign)                             # one run; not repeated for you if it fails
brief = run.brief                                     # give your agent this, and nothing else

outcome = run.attempt_tool("purchase", {"idempotencyKey": "..."})   # for every tool call your agent makes
if isinstance(outcome, AnsweredResult):
    print(outcome.status, outcome.body)               # exactly what the lab answered

lab.abort_open_runs()                                 # gives up any run your agent did not finish
```

**JavaScript / TypeScript**

```bash
cd javascript && npm install && npm run build && npm pack
mkdir try && cd try && npm init -y && npm install ../agentcrashlab-client-*.tgz
cp ../../examples/javascript/quickstart.mjs . && node quickstart.mjs
```

```js
import { AclLab } from "@agentcrashlab/client";

const lab = new AclLab({ baseUrl: process.env.ACL_BASE_URL, apiKey: process.env.ACL_RUNNER_KEY });
const campaign = process.env.ACL_CAMPAIGN_ID;
await lab.connection(campaign, { requireRunnerOnly: true });
const run = await lab.claim(campaign);
const brief = run.brief;                              // give your agent this, and nothing else

const outcome = await run.attemptTool("purchase", { idempotencyKey: "..." });
if (outcome.outcome === "answered") console.log(outcome.status, outcome.body);

await lab.abortOpenRuns();
```

The complete, runnable versions are in [`examples/`](examples/). They use a toy agent that needs no model and no provider key; replace it with your own.

## Documentation

- [Getting started](docs/getting-started.md): from invitation to a first run.
- [How it works](docs/how-it-works.md): planes, credentials, what the SDK sends and never sends.
- [Limitations](docs/limitations.md): what is not provided yet, read before relying on it.
- [Integration contract `acl-integration/1`](docs/contract/): the language-neutral HTTP contract these SDKs implement (published subset).
- [Security policy](SECURITY.md).

## Conformance kit

The JavaScript package includes `acl-conformance`, a kit that starts a local stand-in lab and checks, request by request, that an adapter in **any language** follows the contract (rules C-01 to C-20). A pass means the adapter behaves per the contract in that controlled test. It says nothing about models, agents or the authenticity of an evaluation.

## Status

Draft `0.1`. The JavaScript SDK has been through two independent audits; the Python SDK has not yet had an independent audit. Contract version: `acl-integration/1`.

## Maintainers

See [MAINTAINERS.md](MAINTAINERS.md).

## License

[Apache License 2.0](LICENSE). It covers exactly what is in this repository: the SDK source code, the conformance kit, the tests, the examples and the contract documents. It does not cover the Agent Crash Lab service, which is not part of this repository and is not open source, and it does not grant access to it. It does not license the Agent Crash Lab name or logo. The development tools used to build and check the code (TypeScript, `@types/node`, setuptools, mypy) are not distributed with it and keep their own licenses.
