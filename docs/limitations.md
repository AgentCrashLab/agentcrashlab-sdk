# Limitations

Read this before relying on the SDKs.

**Access**
- Agent Crash Lab is a private beta. An authorised runner key is required; there is no public sign-up and no anonymous mode.
- The service address in the examples is a placeholder. Use the address you were given.

**Scope of the SDKs**
- They play runs. They do not create agents, versions or campaigns, and they cannot read results; those are done in the workspace.
- They are not agents, model wrappers or framework recipes. Recipes for specific frameworks are not provided.
- They contain no scoring or scenario logic. What an evaluation means is defined by the service.

**Known gaps of the contract** (full list in the contract's limitations document)
- A `claim` is not idempotent. If its answer is lost, a run may have been issued to no one; the run expires on its own. The SDK reports an unknown outcome and does not repeat it.
- After the final report the run token is dead; an adapter cannot tell *closed*, *expired*, *replaced* and *wrong* apart from a `401`.
- Answers carry no marker of origin and no per-call identifier, which limits what an adapter can prove about them.

**Python**
- Synchronous only. No `asyncio` variant (threads are used for concurrent batches).
- `http.client` does not use proxies; a corporate proxy is not supported.
- Python cannot make attributes truly private: code running in your process can read the key. The SDK protects against accidents (logs, errors, prompts, serialisation), not against hostile code in your process.
- It has not had an independent audit yet.

**JavaScript**
- Node 24 or newer.
- The transport cannot be replaced on purpose; a separately named `unsafe-testing` entry exists for tests only and must never be given code you do not control.

**Conformance kit**
- Waits shorter than the kit's 50 ms resolution cannot be detected, and the result says so.
- Process-tree clean-up for adapters launched on POSIX systems has not been tested.
- A passing verdict is "the adapter behaves per the contract in this controlled test", nothing more.

**Evaluations**
- Results describe what the lab observed in a simulation. They do not certify an agent as safe for production.
