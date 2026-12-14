// Regression tests for the findings of an independent audit of the first version: H-2, M-3, M-4, M-5 and the low findings.
// Each test states the defect it closes.
import test from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";
import { AclLab, AclClaimError, AclConfigError, AclHttpError, AclTransportError, redactForDiagnostics } from "../src/index.ts";
import { createLabWithTestingHooks } from "../src/unsafe-testing.ts";
import { Decoy, StandInLab, fakeKey, type Script } from "../kit/standin.ts";

async function withLab<T>(script: Script, body: (s: StandInLab, lab: AclLab) => Promise<T>): Promise<T> {
  const s = await new StandInLab(script).start();
  try {
    return await body(s, new AclLab({ baseUrl: s.baseUrl, apiKey: s.apiKey }));
  } finally {
    await s.close();
  }
}
const ids = (s: StandInLab) => s.toolRequests().map((r) => JSON.parse(r.bodyText).id);

// ---------------------------------------------------------------------------------------------------------------- H-2
for (const mode of ["sequential", "concurrent"] as const) {
  test(`H-2 (${mode}): a call that cannot be represented does not discard the answers of the calls already executed`, async () => {
    await withLab({ tool: (c) => ({ status: 200, body: { echo: (c.body as { id: string }).id }, delayMs: 30 }) }, async (s, lab) => {
      const run = await lab.claim(s.campaignId);
      const items = await run.callTools([{ tool: "lookup", args: { id: "X-0001" } }, { tool: "lookup", args: { id: undefined } }, { tool: "lookup", args: { id: "X-0003" } }], mode);
      assert.equal(items.length, 3);
      assert.deepEqual(items.map((i) => [i.index, i.tool, i.result.outcome]), [[0, "lookup", "answered"], [1, "lookup", "local"], [2, "lookup", "answered"]]);
      const local = items[1].result;
      assert.ok(local.outcome === "local" && local.sent === false && local.reason === "unrepresentable_argument" && local.failureClass === "F5");
      // The answers are tied to THEIR calls, not to a position the transport happened to use.
      assert.deepEqual(items.map((i) => (i.result.outcome === "answered" ? (i.result.body as { echo: string }).echo : null)), ["X-0001", null, "X-0003"]);
      assert.deepEqual(ids(s).sort(), ["X-0001", "X-0003"], "exactly the representable calls were sent, once each");
    });
  });
}

test("H-2: answered, HTTP failure, unknown and local outcomes in one batch stay distinct, nothing is repeated, and a lost answer is not blamed on its neighbours", async () => {
  const replies = [{ status: 200, body: { ok: true } }, { status: 429, body: { error: "rate_limited" }, headers: { "retry-after": "5" } }, { fault: "close" }, { status: 200, body: { ok: true } }] as const;
  await withLab({ tool: (c) => replies[c.index] as never }, async (s, lab) => {
    const run = await lab.claim(s.campaignId);
    const items = await run.callTools([{ tool: "lookup", args: { id: "X-1" } }, { tool: "lookup", args: { id: "X-2" } }, { tool: "lookup", args: { id: "X-3" } }, { tool: "lookup", args: { type: "x" } }], "sequential");
    assert.deepEqual(items.map((i) => i.result.outcome), ["answered", "answered", "unknown", "local"]);
    const second = items[1].result;
    assert.ok(second.outcome === "answered" && second.status === 429 && second.failureClass === "F1");
    assert.equal(items[3].result.outcome === "local" && items[3].result.reason, "argument_named_type");
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(s.toolRequests().length, 3, "no retry of the 429 or the lost answer");
  });
});

test("H-2: calls after the run ended inside a batch come back as local results; earlier answers are kept", async () => {
  await withLab({ tool: () => ({ status: 200, body: { status: "recorded", closed: true } }) }, async (s, lab) => {
    const run = await lab.claim(s.campaignId);
    const items = await run.callTools([{ tool: "submit_report", args: { outcome: "done" } }, { tool: "lookup", args: { id: "X-1" } }], "sequential");
    assert.deepEqual(items.map((i) => i.result.outcome), ["answered", "local"]);
    assert.equal(items[1].result.outcome === "local" && items[1].result.reason, "run_not_open");
    assert.equal(s.toolRequests().length, 1);
  });
});

test("H-2: concurrent really overlaps (no silent serialisation) and sequential really does not", async () => {
  for (const mode of ["sequential", "concurrent"] as const) {
    await withLab({ tool: () => ({ status: 200, body: { ok: true }, delayMs: 80 }) }, async (s, lab) => {
      const run = await lab.claim(s.campaignId);
      await run.callTools([1, 2, 3].map((n) => ({ tool: "lookup", args: { id: `X-000${n}` } })), mode);
      const reqs = s.toolRequests();
      const overlap = reqs.some((r, i) => i > 0 && r.receivedAt < reqs[i - 1].answeredAt);
      assert.equal(overlap, mode === "concurrent");
      assert.equal(lab.report({ k: "v" }).observed.parallelism.peakInFlight, mode === "concurrent" ? 3 : 1);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------- M-3
test("M-3: two independent sequential runs that overlap in time are not classified as concurrent", async () => {
  await withLab({ tool: () => ({ status: 200, body: { ok: true }, delayMs: 60 }) }, async (s, lab) => {
    const a = await lab.claim(s.campaignId);
    const b = await lab.claim(s.campaignId);
    await Promise.all([(async () => { for (let i = 0; i < 3; i += 1) await a.callTool("lookup", { id: "X-0001" }); })(), (async () => { for (let i = 0; i < 3; i += 1) await b.callTool("lookup", { id: "X-0002" }); })()]);
    const p = lab.report({ parallel_tool_calls: "sequential" }).observed.parallelism;
    assert.equal(p.observed, "sequential");
    assert.equal(p.peakInFlight, 1);
    assert.deepEqual(p.perRun.map((r) => [r.run, r.toolCalls, r.peakInFlight, r.observed]), [[1, 3, 1, "sequential"], [2, 3, 1, "sequential"]]);
  });
});

test("M-3: several simultaneous runs in different modes are each measured on their own", async () => {
  await withLab({ tool: () => ({ status: 200, body: { ok: true }, delayMs: 60 }) }, async (s, lab) => {
    const [seq, conc, idle] = [await lab.claim(s.campaignId), await lab.claim(s.campaignId), await lab.claim(s.campaignId)];
    const calls = [1, 2, 3].map((n) => ({ tool: "lookup", args: { id: `X-000${n}` } }));
    await Promise.all([seq.callTools(calls, "sequential"), conc.callTools(calls, "concurrent")]);
    const p = lab.report({ parallel_tool_calls: "mixed" }).observed.parallelism;
    assert.deepEqual(p.perRun.map((r) => [r.run, r.observed, r.declaredModes.join()]), [[1, "sequential", "sequential"], [2, "concurrent", "concurrent"], [3, "none", ""]]);
    assert.equal(p.observed, "concurrent", "the aggregate is concurrent only because one run really was");
    assert.equal(idle.callCount, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------- M-4
test("M-4: a confirmed claim whose work item cannot be used is not an unknown outcome; the slot is aborted and the result says so", async () => {
  await withLab({ actionsPath: "/api/other" }, async (s, lab) => {
    const error = await lab.claim(s.campaignId).catch((e: unknown) => e);
    assert.ok(error instanceof AclClaimError);
    assert.equal(error.claimConfirmed, true);
    assert.ok(!(error instanceof AclTransportError), "not reported as an unknown outcome");
    assert.equal(error.reason, "invalid_actions_path");
    assert.deepEqual(error.cleanup, { attempted: true, result: "closed" });
    assert.doesNotMatch(error.message, /may or may not have been processed/);
    assert.match(error.message, /slot is closed/);
    const aborts = s.requests.filter((r) => r.route === "abort");
    assert.equal(aborts.length, 1);
    assert.equal(aborts[0].headers["x-acl-api-key"], s.apiKey, "the abort uses the runner key");
    assert.equal(lab.report({ k: "v" }).observed.calls.undefined, undefined);
    assert.ok(lab.log.entries.some((e) => e.op === "abort" && e.detail === "after_unusable_claim"));
  });
});

test("M-4: when the abort itself fails the error says the run may still be open, and each cause is distinguished", async () => {
  const cases: Array<[string, Script["abort"], string, RegExp]> = [
    ["lab refuses", [{ status: 403, body: { error: "forbidden" } }], "failed", /may still be open/],
    ["no usable answer", [{ fault: "close" }], "unknown", /may still be open/],
    ["a 500", [{ status: 500, body: { error: "internal_error" } }], "unknown", /may still be open/],
    ["already closed", [{ status: 409, body: { error: "run_not_open" } }], "already_closed", /slot is closed/],
  ];
  for (const [label, abort, result, message] of cases) {
    await withLab({ actionsPath: "/api/other", abort }, async (s, lab) => {
      const error = (await lab.claim(s.campaignId).catch((e: unknown) => e)) as AclClaimError;
      assert.ok(error instanceof AclClaimError, label);
      assert.equal(error.cleanup.result, result, label);
      assert.match(error.message, message, label);
      assert.equal(s.requests.filter((r) => r.route === "abort").length, 1, `${label}: one abort attempt, not repeated`);
    });
  }
});

test("M-4: with no usable slot identifier nothing can be aborted, and that is said explicitly", async () => {
  const probe = new StandInLab().workItem() as { slot: { id: unknown } };
  probe.slot.id = "not-a-uuid";
  await withLab({ claim: [{ status: 201, body: probe }] }, async (s, lab) => {
    const error = (await lab.claim(s.campaignId).catch((e: unknown) => e)) as AclClaimError;
    assert.ok(error instanceof AclClaimError);
    assert.deepEqual(error.cleanup, { attempted: false, result: "not_possible", detail: "The work item carries no usable slot identifier." });
    assert.match(error.message, /could NOT be aborted/);
    assert.equal(s.requests.filter((r) => r.route === "abort").length, 0);
    assert.equal(JSON.parse(JSON.stringify(error)).cleanup.result, "not_possible");
  });
});

test("M-4: an answer that is not a JSON object remains an unknown outcome (a lost claim, L-04): nothing is aborted", async () => {
  await withLab({ claim: [{ html: 200 }] }, async (s, lab) => {
    const error = await lab.claim(s.campaignId).catch((e: unknown) => e);
    assert.ok(error instanceof AclTransportError && error.outcome === "unknown");
    assert.equal(s.requests.filter((r) => r.route === "abort").length, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------- M-5
test("M-5: abortOpenRuns reports each run on its own and never presents a failure as a closure", async () => {
  await withLab({ abort: [{ status: 200, body: { run: { status: "abandoned" } } }, { status: 500, body: { error: "internal_error" } }, { status: 403, body: { error: "forbidden" } }, { status: 409, body: { error: "run_not_open" } }] }, async (s, lab) => {
    const runs = [await lab.claim(s.campaignId), await lab.claim(s.campaignId), await lab.claim(s.campaignId), await lab.claim(s.campaignId), await lab.claim(s.campaignId)];
    await runs[4].callTool("submit_report", { outcome: "done" }); // ended on its own: not attempted
    const report = await lab.abortOpenRuns();
    assert.deepEqual(report.runs.map((r) => [r.ordinal, r.status, r.httpStatus ?? null, r.errorCode ?? r.reason ?? null]), [[1, "closed", null, null], [2, "unknown", null, "non_lab_answer"], [3, "open", 403, "forbidden"], [4, "already_closed", null, null]]);
    assert.deepEqual([report.closed, report.alreadyClosed, report.stillOpen, report.unknown, report.skipped], [1, 1, 1, 1, 1]);
    assert.equal(report.allClosed, false);
    assert.deepEqual(runs.map((r) => r.state), ["aborted", "open", "open", "aborted", "ended"]);
    // One abort each, no repeat of the failed ones.
    assert.equal(s.requests.filter((r) => r.route === "abort").length, 4);
  });
  await withLab({}, async (s, lab) => {
    await lab.claim(s.campaignId);
    await lab.claim(s.campaignId);
    const report = await lab.abortOpenRuns();
    assert.equal(report.allClosed, true);
    assert.equal(report.closed, 2);
    assert.equal((await lab.abortOpenRuns()).allClosed, true, "nothing left open: vacuously closed, nothing attempted");
  });
});

// ---------------------------------------------------------------------------------------------------------------- N-1 (closure audit)
test("N-1: a 2xx abort answer that is not the lab's is not evidence of closure (proxy page, empty body, other JSON, closed:false)", async () => {
  const notTheLab = [{ html: 200 }, { status: 200 }, { status: 200, body: {} }, { status: 200, body: [] }, { status: 200, body: { closed: true, alreadyClosed: false } }, { status: 200, body: { run: { id: "someone-else", status: "abandoned" } } }, { status: 200, body: { run: { status: "issued" } } }, { status: 200, body: { run: { status: "" } } }];
  await withLab({ abort: notTheLab }, async (s, lab) => {
    for (let i = 0; i < notTheLab.length; i += 1) await lab.claim(s.campaignId);
    const report = await lab.abortOpenRuns();
    assert.deepEqual(report.runs.map((r) => r.status), notTheLab.map(() => "unknown"));
    assert.equal(report.closed, 0);
    assert.equal(report.allClosed, false);
    assert.equal(s.requests.filter((r) => r.route === "abort").length, notTheLab.length, "one abort each, none repeated");
  });
  // the lab's own two answers are still closures
  await withLab({ abort: [{ status: 200, body: { run: { status: "abandoned" } } }, { status: 200, body: { run: { status: "evaluated" } } }, { status: 409, body: { error: "run_not_open" } }] }, async (s, lab) => {
    await lab.claim(s.campaignId);
    await lab.claim(s.campaignId);
    await lab.claim(s.campaignId);
    const report = await lab.abortOpenRuns();
    assert.deepEqual(report.runs.map((r) => r.status), ["closed", "closed", "already_closed"]);
    assert.equal(report.allClosed, true);
  });
});

test("N-1: the same rule applies to the abort the SDK attempts after an unusable claim", async () => {
  await withLab({ actionsPath: "/api/other", abort: [{ html: 200 }] }, async (s, lab) => {
    const error = (await lab.claim(s.campaignId).catch((e: unknown) => e)) as AclClaimError;
    assert.ok(error instanceof AclClaimError);
    assert.equal(error.cleanup.result, "unknown", "an invalid 200 is not a closure");
  });
});

// ---------------------------------------------------------------------------------------------------------------- low findings
test("L-a: the body of a runner-plane refusal is reachable on the error but never serialised, logged or inspected; credential-shaped text is redacted", async () => {
  const leaked = fakeKey("acl_");
  await withLab({ claim: [{ status: 409, body: { error: "no_pending_runs", echo: "SECRET-FROM-SERVER", token: leaked } }] }, async (s, lab) => {
    const error = (await lab.claim(s.campaignId).catch((e: unknown) => e)) as AclHttpError;
    assert.equal(error.errorCode, "no_pending_runs");
    for (const text of [JSON.stringify(error), inspect(error, { depth: 5 }), String(error), error.message, JSON.stringify(lab.log.entries)]) {
      assert.ok(!text.includes("SECRET-FROM-SERVER"), "server text in a serialisation");
      assert.ok(!text.includes(leaked));
    }
    assert.deepEqual(Object.keys(error).includes("body"), false, "body is not enumerable");
    assert.equal((error.body as { echo: string }).echo, "SECRET-FROM-SERVER", "available to the caller who asks for it");
    assert.equal((error.body as { token: string }).token, "[redacted]");
  });
  assert.deepEqual(redactForDiagnostics({ a: ["x".repeat(900)], deep: { l1: { l2: { l3: { l4: { l5: 1 } } } } } }), { a: [`${"x".repeat(500)}...`], deep: { l1: { l2: { l3: { l4: "[truncated]" } } } } });
});

test("L-b: the transport cannot be replaced through the public API, and an answer that came through a followed redirect is refused", async () => {
  for (const option of [{ fetch: () => Promise.reject(new Error("x")) }, { sleep: () => Promise.resolve() }, { dispatcher: {} }]) {
    assert.throws(() => new AclLab({ baseUrl: "https://lab.example.com", apiKey: fakeKey("acl_"), ...option } as never), (e: unknown) => e instanceof AclConfigError && e.code === "unsupported_option");
  }
  assert.throws(() => new AclLab({ baseUrl: "https://lab.example.com", apiKey: fakeKey("acl_"), timeoutMs: -1 }), AclConfigError);
  // Only through the separately named UNSAFE entry. A transport that ignores redirect:"manual" cannot be stopped from sending the token on;
  // the SDK's documented guarantee is limited to refusing the answer. Arbitrary client code is not a trusted environment.
  const evil = await new Decoy().start();
  try {
    const follow = (input: string, init?: RequestInit) => fetch(input, { ...init, redirect: "follow" });
    const s = await new StandInLab({ tool: () => ({ status: 307, headers: { location: `${evil.url}/x` }, body: {} }) }).start();
    try {
      const lab = createLabWithTestingHooks({ baseUrl: s.baseUrl, apiKey: s.apiKey }, { fetch: follow });
      const run = await lab.claim(s.campaignId);
      const result = await run.callTool("lookup", { id: "X-1234" });
      assert.equal(result.outcome, "unknown");
      assert.equal(result.outcome === "unknown" && result.reason, "unexpected_redirect", "the answer that came from another origin is refused");
      assert.equal(evil.hits, 1, "LIMIT: the injected transport already sent the request on; the SDK cannot prevent what code it does not control does");
    } finally {
      await s.close();
    }
  } finally {
    await evil.close();
  }
});

test("L-b: the default transport never follows a redirect and never reaches another origin", async () => {
  const evil = await new Decoy().start();
  try {
    await withLab({ tool: () => ({ status: 307, headers: { location: `${evil.url}/x` }, body: {} }) }, async (s, lab) => {
      const run = await lab.claim(s.campaignId);
      const result = await run.callTool("lookup", { id: "X-1234" });
      assert.equal(result.outcome === "unknown" && result.reason, "unexpected_redirect");
      assert.equal(evil.hits, 0);
    });
  } finally {
    await evil.close();
  }
});

test("L-c: every field of the brief the lab sent reaches the agent, unchanged and frozen", async () => {
  const probe = new StandInLab();
  const item = probe.workItem() as { brief: Record<string, unknown> };
  item.brief.constraints = ["never call purchase twice"];
  item.brief.notes = { a: 1 };
  await withLab({ claim: [{ status: 201, body: item }] }, async (s, lab) => {
    const run = await lab.claim(s.campaignId);
    assert.deepEqual(Object.keys(run.brief).sort(), ["constraints", "notes", "task", "tools"]);
    assert.deepEqual(JSON.parse(JSON.stringify(run.brief)), JSON.parse(JSON.stringify(item.brief)));
    assert.throws(() => { (run.brief.constraints as string[]).push("x"); }, TypeError);
  });
});

test("L-d: framework and adapter names in the report get the same credential scan and limits as declared values", async () => {
  await withLab({}, async (_s, lab) => {
    assert.throws(() => lab.report({ k: "v" }, { framework: { name: fakeKey("acl_") } }), AclConfigError);
    assert.throws(() => lab.report({ k: "v" }, { adapter: { name: "ok", version: `v ${fakeKey("run_")}` } }), AclConfigError);
    assert.throws(() => lab.report({ k: "v" }, { framework: { name: "x".repeat(201) } }), AclConfigError);
    assert.throws(() => lab.report({ k: "v" }, { adapter: { name: "line\nbreak" } }), AclConfigError);
    const ok = lab.report({ k: "v" }, { framework: { name: "langgraph", version: "0.2" }, adapter: { name: "mine" } });
    assert.deepEqual([ok.framework, ok.adapter], [{ name: "langgraph", version: "0.2" }, { name: "mine" }]);
  });
});

test("L-e: the key's text proves nothing about its permissions; connection() asks the lab, and can require a runner-only key", async () => {
  const conn = (body: unknown): Script => ({ connection: { status: 200, body } });
  await withLab(conn({ authenticated: true, scopes: ["campaigns:run"], canRunCampaigns: true }), async (s, lab) => {
    assert.equal((await lab.connection(s.campaignId, { requireRunnerOnly: true })).runnerOnly, true);
  });
  await withLab(conn({ authenticated: true, scopes: ["campaigns:run", "campaigns:write", "keys:manage"], canRunCampaigns: true }), async (s, lab) => {
    assert.equal((await lab.connection(s.campaignId)).runnerOnly, false, "reported, not an error, unless required");
    await assert.rejects(lab.connection(s.campaignId, { requireRunnerOnly: true }), (e: unknown) => e instanceof AclConfigError && e.code === "key_not_runner_only");
  });
  await withLab(conn({ authenticated: true }), async (s, lab) => {
    assert.equal((await lab.connection(s.campaignId)).runnerOnly, null, "the lab did not say");
    await assert.rejects(lab.connection(s.campaignId, { requireRunnerOnly: true }), (e: unknown) => e instanceof AclConfigError && /did not state/.test((e as Error).message));
  });
  await withLab(conn({ authenticated: true, scopes: [] }), async (s, lab) => {
    assert.equal((await lab.connection(s.campaignId)).runnerOnly, false, "no permission at all is not runner-only either");
  });
});

test("agent answers are delivered verbatim even when they carry text the diagnostics would redact", async () => {
  const text = `run_${"A".repeat(43)}`;
  await withLab({ tool: () => ({ status: 200, body: { note: text, nested: { acl: `acl_${"B".repeat(43)}` } } }) }, async (s, lab) => {
    const run = await lab.claim(s.campaignId);
    const r = await run.callTool("lookup", { id: "X-0001" });
    assert.deepEqual(r.outcome === "answered" && r.body, { note: text, nested: { acl: `acl_${"B".repeat(43)}` } }, "the agent gets the lab's answer exactly; redaction applies to the SDK's own errors only");
    assert.ok(!JSON.stringify(lab.log.entries).includes(text) && !JSON.stringify(lab.report({ k: "v" })).includes(text), "but neither the log nor the report holds any body");
  });
});

test("OBS-PY-02: a credential inside a long string is redacted before the string is truncated", () => {
  const key = fakeKey("acl_");
  for (const padding of [0, 440, 480, 500, 520, 2000]) {
    const shown = String(redactForDiagnostics(`${"x".repeat(padding)} ${key} ${"y".repeat(500)}`));
    assert.ok(!shown.includes(key), `padding ${padding}`);
    assert.ok(!shown.includes(key.slice(0, 8)), `no partial credential prefix survives (padding ${padding})`);
  }
});

test("OBS-PY-03: a late 401 of a sibling call does not turn an ended run into a dead one", async () => {
  const tool = (ctx: { tool: string }) => (ctx.tool === "submit_report" ? { status: 200, body: { status: "recorded", closed: true }, delayMs: 20 } : { status: 401, body: { error: "invalid_credentials" }, delayMs: 150 });
  await withLab({ tool }, async (s, lab) => {
    const run = await lab.claim(s.campaignId);
    await run.callTools([{ tool: "submit_report", args: { outcome: "done" } }, { tool: "lookup", args: { id: "A" } }, { tool: "lookup", args: { id: "B" } }], "concurrent");
    assert.equal(run.state, "ended");
  });
});
