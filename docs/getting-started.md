# Getting started

Agent Crash Lab is in **private beta, by invitation**. You need an authorised access key before any of this works.

## 1. Get access

1. [Request beta access](https://acl-production.agentcrashlab.workers.dev/signup). Public registration is closed; invitations are handled by the Agent Crash Lab team.
2. An invited account receives a workspace key from the team. It opens your workspace; it is not the key the SDK uses.

## 2. Prepare an evaluation in your workspace

In your workspace, register your agent and a version of it, then use **New evaluation** to create a **campaign** for the scenarios you want (and how many times to repeat each), and **Mark ready**. Note the campaign id.

The SDKs do not create campaigns and cannot read results: that is deliberate. Preparing and reading evaluations is done in the workspace; the SDK only plays runs.

## 3. Issue a runner key

In your workspace, under **Integrations**, use **Issue a runner key** to create a **runner key**: an `acl_…` key that holds only the `campaigns:run` scope. It is shown once, expires (1 to 720 hours when issued from the workspace; 24 by default) and can be revoked at any time. It can claim and play runs of a campaign and nothing else; for example, it gets `403` if it tries to read a campaign's results.

Treat it as a secret. Keep it in an environment variable or a secret manager, never in source control, a prompt, or a log.

## 4. Install an SDK

The packages are not published to npm or PyPI yet. Install from this repository:

```bash
# Python 3.11+, standard library only
cd python && python -m pip install .

# JavaScript / TypeScript, Node 24+
cd javascript && npm install && npm run build && npm pack      # then: npm install ./agentcrashlab-client-*.tgz in your project
```

## 5. Run the example

```bash
export ACL_BASE_URL=https://<your lab>
export ACL_RUNNER_KEY=acl_...
export ACL_CAMPAIGN_ID=<campaign id>

python examples/python/quickstart.py
# or
node examples/javascript/quickstart.mjs
```

The example claims one run, shows the toy agent the brief, forwards its tool calls and prints every answer exactly as the lab sent it. For the first scenario you should see the simulated payment answer with an HTTP 504 and a final report accepted with `200`.

If the campaign has no run left you will see `not started: no_pending_runs`. If the key is wrong, `invalid_credentials`.

## 6. Plug in your own agent

Replace the toy agent. The rules are short:

- Give your agent `run.brief` (the task and tools) and **nothing else**. Not the work item, not the run token, not the scenario id.
- Forward **every** tool call to `attempt_tool` / `attemptTool`, and give the agent the answer **as received**, errors included.
- Do not add retries, waits or argument repair around those calls. A simulated failure is what is being measured.
- Always end by calling `abort_open_runs()` / `abortOpenRuns()` in a `finally` block, so a crashed agent does not leave a run open.

Then read the evaluation in your workspace.

## Trying it without the service

The JavaScript package ships a conformance kit with a local stand-in lab, which needs no key and no network:

```bash
node dist/kit/cli.js --json -- python my_adapter.py
```

See the [How it works](how-it-works.md) page and the contract in [`contract/`](contract/).
