# acl-adapter-protocol/1 — how the conformance kit drives an adapter in any language

Part of `acl-integration/1`, **Draft.** It is the one place that says how the kit and an adapter talk when the adapter is not a JavaScript object in the kit's own process.

## 1. What this is, and what it is not

The conformance kit has **one catalogue of rules** (C-01 to C-20, `conformance-rules.md`) and **one stand-in lab** (a scripted HTTP server on loopback that records every request exactly). Neither is re-implemented per language. To test an adapter written in Python, Go, Rust or anything else, the kit runs the adapter as a **local child process** and sends it small JSON messages over HTTP on `127.0.0.1`. The adapter maps each message onto its own code, which talks to the stand-in lab with whatever HTTP client it normally uses. The rules look at what arrives at the stand-in lab; they cannot tell an in-process adapter from an external one.

It is **not** a service. The kit never accepts a command from a network, never listens on anything but loopback, and never executes anything the person running it did not name on their own command line. It is a test harness on the developer's machine.

## 2. Starting an adapter

```
node dist/kit/cli.js [--json] [--startup-timeout ms] [--total-timeout ms] [--catalogue <folder>] -- <command> [args...]
```

Everything after `--` is the adapter's command. The kit starts it **without a shell**, with a **minimal environment** and a fresh random nonce:

| Environment given to the adapter | Why |
| --- | --- |
| `ACL_KIT_NONCE` | 48 hex characters, new for every run. The adapter must require it on every request. |
| `ACL_KIT_PROTOCOL` | `acl-adapter-protocol/1` |
| A short allow-list of the caller's variables: `PATH`, `SystemRoot`, `SystemDrive`, `windir`, `ComSpec`, `PATHEXT`, `TEMP`, `TMP`, `TMPDIR`, `HOME`, `USERPROFILE`, `LOCALAPPDATA`, `APPDATA`, `ProgramFiles`, `ProgramFiles(x86)`, `ProgramData`, `PROCESSOR_ARCHITECTURE`, `NUMBER_OF_PROCESSORS`, `OS`, `LANG`, `LC_ALL`, `PYTHONUTF8`, `PYTHONIOENCODING` | Paths and platform facts so interpreters and launchers find themselves (the Python install manager needs `LOCALAPPDATA`); none is a credential. Nothing else is inherited: a provider key in the caller's environment does **not** reach the adapter. |

The adapter must listen on **`127.0.0.1`, on a port the operating system picks**, and print exactly one line on standard output when it is ready:

```json
{"acl_adapter":{"protocol":"acl-adapter-protocol/1","port":53412}}
```

The kit accepts a port from 1024 to 65535 and connects only to `127.0.0.1` on it. Further output on stdout is drained and ignored; stderr is kept (last 16 KiB) for diagnosis only.

## 3. Messages

Every message is `POST /v1/<operation>` with a JSON body (at most 1 MiB) and the header `x-acl-kit-nonce: <the nonce>`. A request without the right nonce is refused with HTTP 403. Every answer is JSON:

```json
{"ok": true,  "result": { ... }}
{"ok": false, "error": {"message": "short text"}}
```

`ok:false` is the adapter saying *it* refused or failed the operation (for example `open` when the lab refuses the claim). It is not a protocol violation. Anything else (not JSON, no `ok`, a wrong shape, no answer in time) **is** a protocol violation and fails the rule that hit it, with the reason.

| Operation | Request body | `result` |
| --- | --- | --- |
| `hello` | `{}` | `{"protocol":"acl-adapter-protocol/1","name":"…","version":"…","recipe":"openai"?}` — `recipe` only when the OpenAI-style recipe applies (makes C-02 mandatory) |
| `ping` | `{}` | `{}` — measures the channel; see section 5 |
| `open` | `{"baseUrl","apiKey","campaignId","claimQuotaRetry":{"attempts":n,"delayMs":n}}` | `{"session":"<id>"}`. The adapter claims one run from `baseUrl` (always the kit's stand-in lab, always with a **fake** key) and keeps it under the session id. `claimQuotaRetry` is what the adapter *may* use for its declared, bounded wait after `429 run_quota_exceeded`; it may ignore it. |
| `agent_input` | `{"session"}` | `{"value": <exactly what the adapter hands to the agent>}` |
| `framework_tools` | `{"session"}` | `{"value": [ {name, description, inputSchema}… ]}` — the tool definitions as the framework would receive them, converted back from the adapter's own envelope |
| `call` | `{"session","tool","args"}` | a **call result** (section 4) |
| `call_batch` | `{"session","calls":[{"tool","args"}…]}` | `{"results":[call result…]}` — one per call, in emission order, using the adapter's configured parallel mode |
| `fail` | `{"session","message"}` | `{}` — the agent or framework raised; the adapter must end the run (abort, once) |
| `captured` | `{"session"}` | `{"lines":["…"]}` — every text the adapter logged, put into prompts, tool outputs or error messages |
| `report` | `{"session"}` | a **report view** (section 4) |
| `close` | `{"session"}` | `{}` — release the session |
| `shutdown` | `{}` | `{}` — the adapter exits shortly after |

JSON cannot carry `undefined`. Where a rule wants to see how an adapter treats an argument that is *absent*, the argument simply arrives missing; the adapter must send exactly what it was given, or refuse it locally and count it.

## 4. Result shapes

A **call result** is exactly one of:

```json
{"outcome":"answered","status":429,"body":{...},"headers":{"retry-after":"5"}, ...optional extra fields}
{"outcome":"unknown","reason":"network_error", ...}
{"outcome":"local","reason":"unrepresentable_argument"}
```

`answered` carries whatever status the lab sent (any status, errors included) and the exposed headers. `unknown` means no usable answer: the adapter does not know whether the lab executed the call, and **must not** say or imply that it did not. `local` means the adapter refused to send (F5) and nothing reached the lab.

A **report view**:

```json
{"declared": {"framework":"…","framework_version":"…","adapter":"…","adapter_version":"…","integration_contract":"acl-integration/1",
              "validation_mode":"…","client_retries":"none","guardrails":"none","parallel_tool_calls":"sequential"},
 "declaredCounters": {"clientRejected": 1},
 "observed": {"counters": {"claimWaits": 2}}}
```

All `declared` values are strings and all counters are numbers. `observed.counters.claimWaits` must equal the number of times the adapter waited and repeated a claim (rule C-10).

## 5. Limits, timeouts and clean-up (what the kit enforces)

| | Default | What happens at the limit |
| --- | --- | --- |
| Start-up (until the handshake line) | 15 s | the process tree is killed; the run fails with "no handshake line" |
| Each message | 15 s | protocol violation for that rule |
| Whole run | 180 s | the process tree is killed |
| Message size | 1 MiB | protocol violation |
| Kept output | 16 KiB of stderr | the rest is discarded |

The whole **process tree** is killed on `close`, on error, at the deadline, and when the kit's own process exits (`taskkill /T /F` on Windows, a process-group kill elsewhere). A grandchild the adapter starts does not survive (tested).

**Not enforced:** memory or CPU limits (no portable way exists) and any sandboxing of the adapter's file or network access. The adapter runs with the developer's own permissions. Run only code you would run anyway; the kit gives it a stand-in lab's fake credentials, never a real key.

**Channel overhead.** For an external adapter, the kit measures the round trip of `ping` (median of 12 after discarding the first 3) and subtracts it before judging whether the adapter waited. A slow control channel is therefore not mistaken for a hidden timer.

## 6. How the kit tells a hidden wait from legitimate latency

A call's elapsed time = what the lab spent (the stand-in records it exactly) + the channel (above) + **what the adapter added**. A hidden timer or a wait for `Retry-After` lands in the last part. The kit measures, on the same machine at the same moment, what a plain HTTP client adds on top of the lab's time (median and its own noise, before and after the adapter's sample), and judges the adapter to have waited only if its typical overhead exceeds that baseline by more than **4× the baseline's noise and by more than 50 ms**. No fixed timeout is used: a loaded machine raises the bar instead of failing an honest adapter.

**Resolution.** 50 ms is the smallest wait this instrument claims to see (interpreter and scheduler jitter live below it; the Python instrument adds about 14 ms honestly). A wait of less than that is not excluded by the contract; it is just not detectable here. The kit's result says so.

## 7. Writing an adapter in another language

`javascript/kit/examples/minimal_adapter.py` is a complete example in about 250 lines of Python standard library, written from the contract alone (it imports nothing from this repository). It is an instrument to show the kit is language-neutral, **not** the Python SDK.

```
node dist/kit/cli.js --json -- python kit/examples/minimal_adapter.py --mode concurrent
```

An adapter author needs: an HTTP server on loopback with the nonce check, the 12 operations above, and the contract's own obligations on the lab side (`acl-integration-1.md`). Nothing in this protocol is specific to JavaScript.
