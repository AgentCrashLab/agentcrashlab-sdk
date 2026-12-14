// SDK behaviour on the wire, against the stand-in lab (exact requests) and without any model.
import test from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";
import { AclLab, AclClaimError, AclConfigError, AclTransportError, AclUsageError, AclHttpError, validateBaseUrl, validateDeclared, type AclLabOptions } from "../src/index.ts";
import { createLabWithTestingHooks } from "../src/unsafe-testing.ts";
import { Decoy, StandInLab, fakeKey, type Script } from "../kit/standin.ts";

async function withLab<T>(script: Script, body: (s: StandInLab, lab: AclLab) => Promise<T>, options: Partial<AclLabOptions> = {}): Promise<T> {
  const s = await new StandInLab(script).start();
  try {
    return await body(s, new AclLab({ baseUrl: s.baseUrl, apiKey: s.apiKey, ...options }));
  } finally {
    await s.close();
  }
}

test("base URL: https always, http only on loopback, never credentials, query or fragment", () => {
  for (const ok of ["https://lab.example.com", "https://lab.example.com/prefix/", "http://127.0.0.1:8787", "http://localhost:3000", "http://[::1]:3000", "http://127.9.9.9"]) assert.doesNotThrow(() => validateBaseUrl(ok), ok);
  for (const bad of ["http://lab.example.com", "http://localhost.evil.com", "http://127.0.0.1.evil.com", "http://10.0.0.5", "http://0.0.0.0", "ftp://x", "https://user:pw@lab.example.com", "https://lab.example.com?x=1", "https://lab.example.com#f", "", "not a url"]) {
    assert.throws(() => validateBaseUrl(bad), AclConfigError, bad);
  }
  assert.throws(() => validateBaseUrl("http://127.0.0.1", { allowInsecureLoopback: false }), AclConfigError);
  assert.equal(validateBaseUrl("https://lab.example.com/prefix/").base, "https://lab.example.com/prefix");
});

test("the runner key is validated without being echoed", () => {
  const secret = "acl_short";
  assert.throws(() => new AclLab({ baseUrl: "https://lab.example.com", apiKey: secret }), (e: unknown) => e instanceof AclConfigError && !String((e as Error).message).includes(secret));
});

test("a redirect is never followed: no request reaches another origin and the outcome is unknown", async () => {
  const decoy = await new Decoy().start();
  try {
    await withLab({ tool: () => ({ status: 307, headers: { location: `${decoy.url}/steal` }, body: {} }) }, async (s, lab) => {
      const run = await lab.claim(s.campaignId);
      const result = await run.callTool("lookup", { id: "X-1234" });
      assert.equal(result.outcome, "unknown");
      assert.equal(result.outcome === "unknown" && result.reason, "unexpected_redirect");
      assert.equal(decoy.hits, 0);
      assert.equal(s.toolRequests().length, 1);
    });
    await withLab({ claim: [{ status: 302, headers: { location: `${decoy.url}/steal` }, body: {} }] }, async (s, lab) => {
      await assert.rejects(lab.claim(s.campaignId), (e: unknown) => e instanceof AclTransportError && e.reason === "unexpected_redirect" && e.outcome === "unknown");
      assert.equal(decoy.hits, 0);
      assert.equal(s.requests.filter((r) => r.route === "claim").length, 1);
    });
  } finally {
    await decoy.close();
  }
});

test("credentials: the key goes only to the runner plane, the token only to the agent plane, nothing else", async () => {
  await withLab({}, async (s, lab) => {
    await lab.connection(s.campaignId);
    const run = await lab.claim(s.campaignId);
    await run.callTool("lookup", { id: "X-1234" });
    await run.abort();
    for (const r of s.requests) {
      if (r.route === "tool") {
        assert.equal(r.headers["x-acl-run-token"], s.runToken);
        assert.equal(r.headers["x-acl-api-key"], undefined);
        assert.equal(r.headers.authorization, undefined);
      } else {
        assert.equal(r.headers["x-acl-api-key"], s.apiKey);
        assert.equal(r.headers["x-acl-run-token"], undefined);
      }
      assert.equal(r.headers.cookie, undefined);
    }
  });
});

test("secrets do not appear in inspection, JSON, errors or the report", async () => {
  await withLab({ tool: () => ({ fault: "close" }) }, async (s, lab) => {
    const run = await lab.claim(s.campaignId);
    const result = await run.callTool("lookup", { id: "X-1234" });
    const everything = [inspect(lab, { depth: 5 }), inspect(run, { depth: 5 }), JSON.stringify(lab), JSON.stringify(run), JSON.stringify(result), JSON.stringify(lab.report({ framework: "custom" })), JSON.stringify(run.brief), JSON.stringify(lab.log.entries)].join("\n");
    assert.ok(!everything.includes(s.apiKey) && !everything.includes(s.runToken));
    assert.ok(!JSON.stringify(run.brief).includes("scenario"), "the brief held no scenario id");
  });
  const decoyKey = fakeKey("acl_");
  const err = await new AclLab({ baseUrl: "http://127.0.0.1:1", apiKey: decoyKey, timeoutMs: 500 }).connection().catch((e: unknown) => e);
  assert.ok(err instanceof AclTransportError);
  assert.ok(!String((err as Error).message).includes(decoyKey) && !String((err as Error).message).includes("127.0.0.1"));
});

test("the brief is frozen and holds only task and tools", async () => {
  await withLab({}, async (s, lab) => {
    const run = await lab.claim(s.campaignId);
    assert.deepEqual(Object.keys(run.brief).sort(), ["task", "tools"]); // the stand-in's brief has exactly these two
    assert.throws(() => { (run.brief.tools as unknown[]).push({}); }, TypeError);
    assert.equal(Object.keys(run).some((k) => /token|scenario|slot/i.test(k)), false);
    assert.equal(JSON.stringify(run.controlRef()).includes("scenario"), false);
  });
});

test("an absolute or odd actionsPath in a work item is refused and nothing is sent to it", async () => {
  const decoy = await new Decoy().start();
  try {
    for (const actionsPath of [`${decoy.url}/api/simulations/00000000-0000-4000-8000-000000000000/actions`, "//evil.example/api/simulations/00000000-0000-4000-8000-000000000000/actions", "/api/simulations/x/actions", "/api/other"]) {
      await withLab({ actionsPath }, async (s, lab) => {
        // The lab confirmed the claim: this is not an unknown outcome, and the slot is given back (M-4).
        await assert.rejects(lab.claim(s.campaignId), (e: unknown) => e instanceof AclClaimError && e.claimConfirmed && e.reason === "invalid_actions_path" && e.cleanup.result === "closed");
        assert.equal(s.toolRequests().length, 0);
        assert.equal(s.requests.filter((r) => r.route === "abort").length, 1);
      });
    }
    assert.equal(decoy.hits, 0);
  } finally {
    await decoy.close();
  }
});

test("arguments that JSON cannot carry faithfully are refused before sending; the key `type` is reserved", async () => {
  await withLab({}, async (s, lab) => {
    const run = await lab.claim(s.campaignId);
    for (const args of [{ a: undefined }, { a: Number.NaN }, { a: 1n }, { a: () => 1 }, { a: new Date() }, { type: "x" }, null as never, [] as never]) await assert.rejects(run.callTool("lookup", args), AclUsageError);
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    await assert.rejects(run.callTool("lookup", cyc), AclUsageError);
    assert.equal(s.toolRequests().length, 0);
    assert.equal(run.state, "open");
    await run.callTool("lookup", { id: "X-1234", nested: { list: [1, "a", null, true] } });
    assert.deepEqual(JSON.parse(s.toolRequests()[0].bodyText), { type: "lookup", id: "X-1234", nested: { list: [1, "a", null, true] } });
  });
});

test("a timeout is an unknown outcome and the call is not repeated", async () => {
  await withLab({ tool: () => ({ status: 200, body: { ok: true }, delayMs: 400 }) }, async (s, lab) => {
    const run = await lab.claim(s.campaignId);
    const result = await run.callTool("lookup", { id: "X-1234" });
    assert.equal(result.outcome === "unknown" && result.reason, "timeout");
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(s.toolRequests().length, 1);
  }, { timeoutMs: 100 });
});

test("an oversized answer is an unknown outcome", async () => {
  await withLab({ tool: () => ({ status: 200, body: { pad: "x".repeat(5000) } }) }, async (s, lab) => {
    const run = await lab.claim(s.campaignId);
    const result = await run.callTool("lookup", { id: "X-1234" });
    assert.equal(result.outcome === "unknown" && result.reason, "response_too_large");
  }, { maxResponseBytes: 1000 });
});

test("a 401 on the agent plane ends the run for the SDK and is not retried; 429 action_limit_reached ends it too", async () => {
  await withLab({ tool: () => ({ status: 401, body: { error: "invalid_credentials" } }) }, async (s, lab) => {
    const run = await lab.claim(s.campaignId);
    const r = await run.callTool("lookup", { id: "X-1234" });
    assert.equal(r.outcome === "answered" && r.failureClass, "F3");
    assert.equal(run.state, "dead");
    await assert.rejects(run.callTool("lookup", { id: "X-1234" }), AclUsageError);
    assert.equal(s.toolRequests().length, 1);
  });
  await withLab({ tool: () => ({ status: 429, body: { error: "action_limit_reached", closed: true } }) }, async (s, lab) => {
    const run = await lab.claim(s.campaignId);
    const r = await run.callTool("lookup", { id: "X-1234" });
    assert.equal(r.outcome === "answered" && r.runEnded, true);
    assert.equal(run.state, "ended");
  });
});

test("answers are classified by origin and always returned unchanged", async () => {
  const replies = [
    { status: 429, body: { error: "rate_limited" }, headers: { "retry-after": "9" } },
    { status: 504, body: { error: "gateway_timeout", retryable: true } },
    { status: 403, body: { error: "forbidden", message: "This operation requires a role you do not hold." } },
    { status: 400, body: { error: "invalid_request" } },
    { status: 409, body: { error: "concurrent_update", retryable: true } },
    { status: 409, body: { error: "revision_conflict" } },
    { status: 200, body: { ok: true } },
    { status: 500, body: { error: "internal_error" } },
    { status: 502, body: { oops: true } },
    { html: 502 },
    { status: 200, body: undefined },
  ] as const;
  const expected = ["F1", "F1", "F1", "F2", "F3", "F1", "ok", "unknown", "unknown", "unknown", "unknown"];
  await withLab({ tool: (c) => replies[c.index] as never }, async (s, lab) => {
    const run = await lab.claim(s.campaignId);
    for (const [i, want] of expected.entries()) {
      const r = await run.callTool("lookup", { id: `X-${1000 + i}` });
      assert.equal(r.outcome === "unknown" ? "unknown" : r.failureClass, want, `reply ${i}`);
      if (r.outcome === "answered") assert.deepEqual(r.body, (replies[i] as { body: unknown }).body);
    }
    assert.equal(s.toolRequests().length, expected.length);
  });
});

test("parallelism is what the caller declares: sequential waits for each answer, concurrent overlaps, and the report says which", async () => {
  for (const mode of ["sequential", "concurrent"] as const) {
    await withLab({ tool: () => ({ status: 200, body: { ok: true }, delayMs: 100 }) }, async (s, lab) => {
      const run = await lab.claim(s.campaignId);
      const results = await run.callTools([{ tool: "lookup", args: { id: "X-0001" } }, { tool: "lookup", args: { id: "X-0002" } }, { tool: "lookup", args: { id: "X-0003" } }], mode);
      assert.equal(results.length, 3);
      assert.deepEqual(results.map((r) => [r.index, r.tool, r.result.outcome]), [[0, "lookup", "answered"], [1, "lookup", "answered"], [2, "lookup", "answered"]]);
      const ids = s.toolRequests().map((r) => JSON.parse(r.bodyText).id);
      assert.deepEqual([...ids].sort(), ["X-0001", "X-0002", "X-0003"]);
      if (mode === "sequential") assert.deepEqual(ids, ["X-0001", "X-0002", "X-0003"]);
      const report = lab.report({ parallel_tool_calls: mode });
      assert.equal(report.observed.parallelism.observed, mode);
      assert.deepEqual(report.observed.parallelism.declaredModes, [mode]);
      await assert.rejects(run.callTools([], "default" as never), AclUsageError);
    });
  }
});

test("claim: a bounded wait only after run_quota_exceeded; nothing else is repeated, and a transport failure never repeats", async () => {
  const quota = { status: 429, body: { error: "run_quota_exceeded", retryable: true } } as const;
  const item = new StandInLab().workItem();
  const s2 = await new StandInLab({ claim: [quota, quota, { status: 201, body: item }] }).start();
  try {
    let slept = 0;
    const lab = createLabWithTestingHooks({ baseUrl: s2.baseUrl, apiKey: s2.apiKey }, { sleep: async () => { slept += 1; } });
    const run = await lab.claim(s2.campaignId, { quotaRetry: { attempts: 3, delayMs: 10 } });
    assert.equal(run.state, "open");
    assert.equal(slept, 2);
    assert.equal(s2.requests.filter((r) => r.route === "claim").length, 3);
    assert.equal(lab.report({ k: "v" }).observed.counters.claimWaits, 2);
  } finally {
    await s2.close();
  }
  for (const reply of [{ status: 409, body: { error: "no_pending_runs" } }, { status: 401, body: { error: "invalid_credentials" } }, { status: 403, body: { error: "forbidden" } }, { fault: "close" }, { status: 500, body: { error: "internal_error" } }] as const) {
    await withLab({ claim: [reply as never] }, async (st, lab) => {
      let slept = 0;
      const l = createLabWithTestingHooks({ baseUrl: st.baseUrl, apiKey: st.apiKey }, { sleep: async () => { slept += 1; } });
      await assert.rejects(l.claim(st.campaignId, { quotaRetry: { attempts: 5, delayMs: 1 } }));
      assert.equal(slept, 0);
      assert.equal(st.requests.filter((r) => r.route === "claim").length, 1);
      void lab;
    });
  }
});

test("abort and token re-issue may repeat after a transport failure only when asked, and say so in the report", async () => {
  await withLab({ abort: [{ fault: "close" }, { status: 409, body: { error: "run_not_open" } }] }, async (s, lab) => {
    const run = await lab.claim(s.campaignId);
    await assert.rejects(run.abort(), AclTransportError); // default: one attempt
    assert.equal(s.requests.filter((r) => r.route === "abort").length, 1);
  });
  await withLab({ abort: [{ fault: "close" }, { status: 409, body: { error: "run_not_open" } }] }, async (s, lab) => {
    const run = await lab.claim(s.campaignId);
    const outcome = await run.abort({ repeatsOnTransportFailure: 1 });
    assert.deepEqual(outcome, { alreadyClosed: true });
    assert.equal(s.requests.filter((r) => r.route === "abort").length, 2);
    assert.equal(lab.report({ x: "y" }).observed.counters.transportRepeats, 1);
    assert.equal(run.state, "aborted");
  });
});

test("the local report separates declared from observed, refuses secrets and has no way to be sent", async () => {
  await withLab({}, async (s, lab) => {
    const run = await lab.claim(s.campaignId);
    await run.callTool("lookup", { id: "X-1234" });
    const report = lab.report({ framework: "custom", parallel_tool_calls: "sequential" }, { declaredCounters: { clientRetried: 2 } });
    assert.equal(report.localOnly, true);
    assert.deepEqual(Object.keys(report).sort(), ["contract", "declared", "declaredCounters", "localOnly", "observed", "schema", "sdk"]);
    assert.equal(report.declared.framework, "custom");
    assert.equal(report.observed.calls.lookup.count, 1);
    assert.equal(report.declaredCounters.clientRetried, 2);
    assert.throws(() => lab.report({ note: fakeKey("acl_") }), AclConfigError);
    assert.throws(() => lab.report({ note: `token ${fakeKey("run_")}` }), AclConfigError);
    assert.throws(() => validateDeclared({ "bad key": "x" }), AclConfigError);
    assert.throws(() => validateDeclared({ k: "x".repeat(201) }), AclConfigError);
    assert.throws(() => validateDeclared(Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, "v"]))), AclConfigError);
    const before = s.requests.length;
    JSON.stringify(report);
    assert.equal(s.requests.length, before);
    assert.equal(typeof (lab as unknown as { sendReport?: unknown }).sendReport, "undefined");
  });
});

test("no source file of the SDK depends on anything outside the repository, and none touches the process environment", async () => {
  const { readFileSync, readdirSync } = await import("node:fs");
  const dir = new URL("../src/", import.meta.url);
  const imports = new Set<string>();
  for (const f of readdirSync(dir)) {
    const text = readFileSync(new URL(f, dir), "utf8");
    for (const m of text.matchAll(/from\s+"([^"]+)"/g)) imports.add(m[1]);
    assert.ok(!/process\.env|child_process|node:fs|node:net|node:http/.test(text), `${f} reaches outside its job`);
    assert.ok(!/console\.(log|error|warn|debug)/.test(text), `${f} writes to the console`);
  }
  for (const spec of imports) assert.ok(spec.startsWith("./") || spec === "../vendor/acl-client.mjs", `unexpected import ${spec}`);
  // The reference client is reached from exactly one file.
  const reach = readdirSync(dir).filter((f) => readFileSync(new URL(f, dir), "utf8").includes("../vendor/"));
  assert.deepEqual(reach, ["client-bridge.ts"]);
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.deepEqual(pkg.dependencies, {});
  assert.deepEqual(pkg.devDependencies, { "@types/node": "24.19.2", typescript: "5.9.3" }, "development tools only, exact versions");
  assert.equal(pkg.private, true);
});

test("AclHttpError carries the lab's code and what is guaranteed about the effect", async () => {
  await withLab({ claim: [{ status: 409, body: { error: "no_pending_runs", progress: { total: 1 } } }] }, async (s, lab) => {
    await assert.rejects(lab.claim(s.campaignId), (e: unknown) => e instanceof AclHttpError && e.status === 409 && e.errorCode === "no_pending_runs" && e.applied === "no" && e.failureClass === "F3");
  });
});
