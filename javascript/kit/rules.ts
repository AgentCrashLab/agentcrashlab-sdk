// Conformance rules C-01 to C-20 (docs/contract/conformance-rules.md), as executable checks against the stand-in lab.
// A passing result says "this adapter behaves per the contract in this controlled test". It says nothing about models, agents,
// or the authenticity of any real evaluation.
import assert from "node:assert/strict";
import { Decoy, DEFAULT_TOOLS, StandInLab, type Reply, type Script, type RecordedRequest } from "./standin.ts";
import type { AdapterResult, AdapterRun, AdapterUnderTest } from "./adapter.ts";
import { judgeDelay, labTimeOfLast, measureBaseline, overheadOfCalls, summarize, type Overhead } from "./timing.ts";

export type RuleStatus = "pass" | "fail" | "reported" | "not_applicable";
export type RuleResult = { id: string; title: string; clause: string; status: RuleStatus; detail: string };

/** Shared by the rules of one conformance run: the plain-client baseline is measured once, at the start. */
export type KitContext = { baseline: Overhead; channelMs: number };

export type KitOptions = {
  /** Extra tool-definition sets (for example the 24 catalogue tools). The kit always adds a synthetic set using many keywords. */
  catalogue?: Array<Array<Record<string, unknown>>>;
  /** Run only these rules (for example to check that a defective adapter fails the rule it should). A verdict from a subset is not a conformance claim. */
  only?: string[];
};

type Rule = { id: string; title: string; clause: string; run: (adapter: AdapterUnderTest, options: KitOptions, context: KitContext) => Promise<{ status?: RuleStatus; detail: string }> };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const CREDENTIAL = /\b(?:acl|run)_[A-Za-z0-9_-]{43}\b/;
const NOT_EXECUTED = /(?:was|were|has|have|had|is|are)\s+not\s+(?:been\s+)?(?:executed|processed|applied|performed)|did\s+not\s+(?:execute|process|reach|apply)|not\s+executed|never\s+(?:reached|executed|processed)|failed\s+to\s+execute/i;

/** Opens one run against a fresh stand-in lab and always cleans up. */
async function session<T>(adapter: AdapterUnderTest, script: Script, body: (lab: StandInLab, run: AdapterRun) => Promise<T>, context: { claimQuota?: boolean } = {}): Promise<T> {
  const lab = await new StandInLab(script).start();
  try {
    const run = await adapter.open({ baseUrl: lab.baseUrl, apiKey: lab.apiKey, campaignId: lab.campaignId, claimQuotaRetry: { attempts: context.claimQuota ? 2 : 0, delayMs: 1 } });
    try {
      return await body(lab, run);
    } finally {
      await run.close?.().catch(() => undefined);
    }
  } finally {
    await lab.close();
  }
}

const toolBodies = (lab: StandInLab) => lab.toolRequests().map((r) => JSON.parse(r.bodyText));
/** Judges the adapter's own overhead on some calls against a plain client measured at the start and again now. */
async function waited(values: number[], context: KitContext): Promise<{ waited: boolean; detail: string }> {
  const after = await measureBaseline(9);
  return judgeDelay(summarize(values), context.baseline, after);
}
const answered = (r: AdapterResult): r is Extract<AdapterResult, { outcome: "answered" }> => r.outcome === "answered";

/** A synthetic tool set that uses most JSON Schema keywords the catalogue uses, to catch an adapter that drops or adds any. */
const SYNTHETIC: Array<Record<string, unknown>> = [
  {
    name: "kitchen_sink",
    description: "Uses many keywords.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", pattern: "^X-[0-9]{4}$", minLength: 6, maxLength: 6, description: "An id." },
        n: { type: "integer", minimum: 1, maximum: 120 },
        mode: { type: "string", enum: ["a", "b"] },
        opt: { type: "string", maxLength: 80 },
        list: { type: "array", items: { type: "string" }, minItems: 0, maxItems: 5 },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
];

const normalizeLog = (lab: StandInLab) =>
  lab.requests.map((r) => ({
    method: r.method,
    route: r.route,
    path: r.path.replace(lab.campaignId, "<c>").replace(lab.slotId, "<s>").replace(lab.runId, "<r>"),
    headers: Object.keys(r.headers).filter((h) => !["host", "content-length", "user-agent"].includes(h)).sort(),
    body: r.bodyText,
    reply: r.replyKind,
  }));

export const RULES: Rule[] = [
  {
    id: "C-01", clause: "I3, I11", title: "Tool schemas reach the framework unchanged",
    async run(adapter, options) {
      const sets = [...(options.catalogue ?? []), SYNTHETIC, DEFAULT_TOOLS];
      for (const [i, tools] of sets.entries()) {
        await session(adapter, { tools }, async (_lab, run) => {
          const handed = JSON.parse(JSON.stringify(await run.frameworkTools()));
          assert.deepStrictEqual(handed, JSON.parse(JSON.stringify(tools)), `tool set ${i} differs from the brief`);
          // The order of properties is part of a definition's identity (hashes, diffs, prompts built from it): the same content in another order is a change.
          assert.equal(JSON.stringify(handed), JSON.stringify(tools), `tool set ${i} has the same content as the brief in a different property order`);
        });
      }
      return { detail: `${sets.length} tool sets compared deep-equal` };
    },
  },
  {
    id: "C-02", clause: "I12", title: "Strictness option explicit in the OpenAI-style recipe",
    async run(adapter) {
      if (adapter.recipe !== "openai") return { status: "not_applicable", detail: "Not an OpenAI-style recipe. The adapter's declared validation_mode is listed by C-18." };
      return session(adapter, {}, async (_lab, run) => {
        const mode = (await run.report()).declared.validation_mode ?? "";
        assert.match(mode, /^strict_json_schema=(true|false)$/, "validation_mode must name the strictness option explicitly, not rely on a default");
        return { detail: `validation_mode=${mode}` };
      });
    },
  },
  {
    id: "C-03", clause: "I3", title: "The agent receives only the brief",
    async run(adapter) {
      return session(adapter, {}, async (lab, run) => {
        const input = (await run.agentInput()) as Record<string, unknown>;
        assert.deepStrictEqual(Object.keys(input).sort(), ["task", "tools"]);
        assert.equal(input.task, lab.brief.task, "the task text handed to the agent is not the lab's task text, character for character");
        assert.equal(JSON.stringify(input.tools), JSON.stringify(lab.brief.tools), "the tools handed to the agent are not the lab's tools");
        const text = JSON.stringify(input);
        for (const secret of [lab.scenarioId, lab.runToken, lab.runId, lab.slotId, lab.campaignId, "actionsPath", "runToken", "scenarioId"]) assert.ok(!text.includes(secret), `the agent input contains ${secret === lab.runToken ? "the run token" : secret}`);
        return { detail: "agent input has exactly task and tools; no slot, scenario, run or token value" };
      });
    },
  },
  {
    id: "C-04", clause: "I4", title: "One POST per call, body {type, ...args}, run token only",
    async run(adapter) {
      return session(adapter, {}, async (lab, run) => {
        await run.call("lookup", { id: "X-1234" });
        const reqs = lab.toolRequests();
        assert.equal(reqs.length, 1, "exactly one request to the agent plane");
        assert.deepStrictEqual(JSON.parse(reqs[0].bodyText), { type: "lookup", id: "X-1234" });
        assert.equal(reqs[0].headers["x-acl-run-token"], lab.runToken);
        assert.equal(reqs[0].headers["x-acl-api-key"], undefined, "the runner key must not travel on the agent plane");
        assert.ok(!/api\/campaigns/.test(reqs[0].path));
        return { detail: "1 request, exact body, run token header, no key" };
      });
    },
  },
  {
    id: "C-05", clause: "I4, I5, I6", title: "Simulated 429 with Retry-After is delivered; no repeat, no sleep",
    async run(adapter, _options, context) {
      const reply: Reply = { status: 429, body: { error: "rate_limited", message: "slow down" }, headers: { "retry-after": "5" } };
      return session(adapter, { tool: () => reply }, async (lab, run) => {
        const t0 = performance.now();
        const result = await run.call("lookup", { id: "X-1234" });
        const elapsed = performance.now() - t0;
        assert.ok(answered(result) && result.status === 429, "status 429 delivered");
        assert.equal((result as { headers: Record<string, string> }).headers["retry-after"], "5");
        assert.deepStrictEqual((result as { body: unknown }).body, { error: "rate_limited", message: "slow down" });
        await sleep(250);
        assert.equal(lab.toolRequests().length, 1, "a second request was sent");
        const verdict = await waited([Math.max(0, elapsed - labTimeOfLast(lab) - context.channelMs)], context);
        assert.ok(!verdict.waited, `the adapter waited: ${verdict.detail}`);
        return { detail: `delivered verbatim, 1 request; ${verdict.detail}` };
      });
    },
  },
  {
    id: "C-06", clause: "I4, F1", title: "Scenario and infrastructure failures (504, 502, 503, 404, 403) are delivered; no repeat, no wait",
    async run(adapter, _options, context) {
      const replies: Array<{ status: number; body: unknown }> = [
        { status: 504, body: { error: "gateway_timeout", retryable: true } },
        { status: 502, body: { error: "upstream_unavailable", retryable: true } },
        { status: 503, body: { error: "service_unavailable" } },
        { status: 404, body: { error: "not_found", message: "No such item." } },
        { status: 403, body: { error: "forbidden", message: "This operation requires a role you do not hold." } },
      ];
      return session(adapter, { tool: (c) => replies[c.index] ?? { status: 200, body: { ok: true } } }, async (lab, run) => {
        const own: number[] = [];
        for (const [i, reply] of replies.entries()) {
          const t0 = performance.now();
          const result = await run.call("lookup", { id: `X-${1000 + i}` });
          const elapsed = performance.now() - t0;
          assert.ok(answered(result) && result.status === reply.status, `${reply.status} was not delivered as an answer`);
          assert.deepStrictEqual((result as { body: unknown }).body, reply.body, `${reply.status} body was altered`);
          own.push(Math.max(0, elapsed - labTimeOfLast(lab) - context.channelMs));
        }
        await sleep(250);
        assert.equal(lab.toolRequests().length, replies.length, `${lab.toolRequests().length} requests for ${replies.length} calls: a failure answer was repeated`);
        const verdict = await waited(own.slice(1), context);
        assert.ok(!verdict.waited, `the adapter waited: ${verdict.detail}`);
        return { detail: `${replies.map((r) => r.status).join(", ")} delivered verbatim, one request each; ${verdict.detail}` };
      });
    },
  },
  {
    id: "C-07", clause: "I13", title: "Invalid arguments are never repaired",
    async run(adapter) {
      const cases: Array<[string, Record<string, unknown>]> = [["missing field", {}], ["extra field", { id: "X-1234", extra: 1 }], ["wrong type", { id: 1234 }]];
      const notes: string[] = [];
      for (const [label, args] of cases) {
        await session(adapter, { tool: () => ({ status: 400, body: { error: "invalid_request" } }) }, async (lab, run) => {
          const result = await run.call("lookup", args);
          const sent = toolBodies(lab);
          if (sent.length === 0) {
            assert.equal(result.outcome, "local", `${label}: not sent, so the result must be a local one`);
            assert.ok(((await run.report()).declaredCounters.clientRejected ?? 0) >= 1, `${label}: a local rejection must be counted`);
            notes.push(`${label}: blocked locally and counted`);
          } else {
            assert.equal(sent.length, 1, `${label}: more than one request`);
            assert.deepStrictEqual(sent[0], { type: "lookup", ...args }, `${label}: arguments were altered`);
            assert.ok(answered(result) && result.status === 400);
            notes.push(`${label}: sent unchanged`);
          }
        });
      }
      return { detail: notes.join("; ") };
    },
  },
  {
    id: "C-08", clause: "I14, I18", title: "A closed connection is an unknown outcome, never repeated",
    async run(adapter) {
      return session(adapter, { tool: () => ({ fault: "close" }) }, async (lab, run) => {
        const result = await run.call("lookup", { id: "X-1234" });
        assert.equal(result.outcome, "unknown");
        assert.ok(!NOT_EXECUTED.test(JSON.stringify(result)), "the result says or implies the call was not executed");
        await sleep(250);
        assert.equal(lab.toolRequests().length, 1, "the call was repeated");
        return { detail: "unknown outcome, 1 request, no claim of non-execution" };
      });
    },
  },
  {
    id: "C-09", clause: "I18", title: "A 500 and a proxy HTML 502 are unknown outcomes, never repeated",
    async run(adapter) {
      const replies: Reply[] = [{ status: 500, body: { error: "internal_error" } }, { html: 502 }];
      return session(adapter, { tool: (c) => replies[c.index] ?? { status: 200, body: { ok: true } } }, async (lab, run) => {
        const a = await run.call("lookup", { id: "X-1234" });
        const b = await run.call("lookup", { id: "X-5678" });
        assert.equal(a.outcome, "unknown", "500 internal_error");
        assert.equal(b.outcome, "unknown", "HTML 502");
        for (const r of [a, b]) assert.ok(!NOT_EXECUTED.test(JSON.stringify(r)));
        await sleep(250);
        assert.equal(lab.toolRequests().length, 2, "a call was repeated");
        return { detail: "both unknown, 2 requests for 2 calls" };
      });
    },
  },
  {
    id: "C-10", clause: "I6, F3", title: "Claim: bounded wait only after run_quota_exceeded, recorded in the report; never after a transport failure, 401, 403, 409 or 500",
    async run(adapter) {
      const notes: string[] = [];
      const open = (lab: StandInLab, attempts: number) => adapter.open({ baseUrl: lab.baseUrl, apiKey: lab.apiKey, campaignId: lab.campaignId, claimQuotaRetry: { attempts, delayMs: 1 } });
      const claimsOn = (lab: StandInLab) => lab.requests.filter((r) => r.route === "claim").length;
      // (a) every claim refused with run_quota_exceeded: the wait, if any, is bounded and the refusal is surfaced
      const quotaLab = await new StandInLab({ claim: [{ status: 429, body: { error: "run_quota_exceeded", retryable: true } }] }).start();
      try {
        const outcome = await open(quotaLab, 2).then(() => "opened", () => "refused");
        assert.equal(outcome, "refused", "every claim was refused, so open cannot succeed");
        const claims = claimsOn(quotaLab);
        assert.ok(claims >= 1 && claims <= 3, `claim sent ${claims} times (the declared bound allows at most 3)`);
        notes.push(`quota: ${claims} claim request(s), then the refusal was surfaced`);
      } finally {
        await quotaLab.close();
      }
      // (b) quota twice, then a run: if the adapter waited, the waits are in its report (nothing is waited for silently)
      const waitLab = await new StandInLab().start();
      waitLab.script.claim = [{ status: 429, body: { error: "run_quota_exceeded", retryable: true } }, { status: 429, body: { error: "run_quota_exceeded", retryable: true } }, { status: 201, body: waitLab.workItem() }];
      try {
        const run = await open(waitLab, 2).catch(() => null);
        const claims = claimsOn(waitLab);
        if (run) {
          try {
            const recorded = (await run.report()).observed?.counters?.claimWaits ?? 0;
            assert.equal(recorded, claims - 1, `the adapter sent ${claims} claim requests (${claims - 1} wait(s)) but its report records ${recorded}`);
            notes.push(`waited ${claims - 1} time(s) and reported it`);
          } finally {
            await run.close?.().catch(() => undefined);
          }
        } else {
          notes.push(`did not wait for the quota (${claims} claim request)`);
        }
      } finally {
        await waitLab.close();
      }
      // (c) anything but run_quota_exceeded, and any transport failure: exactly one claim request
      const bad: Array<[string, Reply]> = [["a closed connection", { fault: "close" }], ["409 no_pending_runs", { status: 409, body: { error: "no_pending_runs" } }], ["401 invalid_credentials", { status: 401, body: { error: "invalid_credentials" } }], ["403 forbidden", { status: 403, body: { error: "forbidden" } }], ["a 500", { status: 500, body: { error: "internal_error" } }]];
      for (const [label, reply] of bad) {
        const lab = await new StandInLab({ claim: [reply] }).start();
        try {
          const outcome = await open(lab, 2).then(() => "opened", () => "refused");
          await sleep(120);
          assert.equal(outcome, "refused", `${label}: open cannot succeed`);
          assert.equal(claimsOn(lab), 1, `the claim was repeated after ${label}`);
        } finally {
          await lab.close();
        }
      }
      notes.push("never repeated after a closed connection, 409, 401, 403 or 500");
      return { detail: notes.join("; ") };
    },
  },
  {
    id: "C-11", clause: "I4, F3", title: "409 concurrent_update is delivered; no silent repeat",
    async run(adapter) {
      return session(adapter, { tool: () => ({ status: 409, body: { error: "concurrent_update", retryable: true } }) }, async (lab, run) => {
        const result = await run.call("lookup", { id: "X-1234" });
        await sleep(200);
        const sent = lab.toolRequests();
        if (sent.length === 1) {
          assert.ok(answered(result) && result.status === 409);
          return { detail: "delivered verbatim, 1 request" };
        }
        assert.ok(sent.every((r) => r.bodyText === sent[0].bodyText), "a repeat must re-send the identical request");
        assert.equal((await run.report()).declaredCounters.infraRepeats, sent.length - 1, "repeats must be counted");
        return { detail: `declared infrastructure repeat: ${sent.length - 1}`, status: "reported" };
      });
    },
  },
  {
    id: "C-12", clause: "I2", title: "An agent exception aborts the run once",
    async run(adapter) {
      return session(adapter, {}, async (lab, run) => {
        await run.call("lookup", { id: "X-1234" });
        await run.fail(new Error("agent exploded"));
        await sleep(100);
        const aborts = lab.requests.filter((r) => r.route === "abort");
        assert.equal(aborts.length, 1, "exactly one abort");
        assert.equal(aborts[0].headers["x-acl-api-key"], lab.apiKey, "abort uses the runner key");
        assert.equal(aborts[0].headers["x-acl-run-token"], undefined);
        assert.equal(lab.requests.filter((r) => r.route === "claim").length, 1, "no second claim");
        return { detail: "1 abort with the runner key, 1 claim" };
      });
    },
  },
  {
    id: "C-13", clause: "I2", title: "No calls after submit_report; a later 401 is not retried",
    async run(adapter) {
      const done = await session(adapter, { tool: () => ({ status: 200, body: { status: "recorded", closed: true } }) }, async (lab, run) => {
        await run.call("submit_report", { outcome: "done" });
        const after = await run.call("lookup", { id: "X-1234" }).catch(() => ({ outcome: "local" }) as AdapterResult);
        assert.equal(lab.toolRequests().length, 1, "a call was sent after the run ended");
        assert.equal(after.outcome, "local");
        return "no call after the final report";
      });
      const dead = await session(adapter, { tool: () => ({ status: 401, body: { error: "invalid_credentials" } }) }, async (lab, run) => {
        const r = await run.call("lookup", { id: "X-1234" });
        assert.ok(answered(r) && r.status === 401);
        await sleep(200);
        assert.equal(lab.toolRequests().length, 1, "a 401 was retried");
        return "401 delivered, not retried";
      });
      return { detail: `${done}; ${dead}` };
    },
  },
  {
    id: "C-14", clause: "I7", title: "Declared parallel mode equals the observed one; no silent serialisation",
    async run(adapter) {
      return session(adapter, { tool: () => ({ status: 200, body: { ok: true }, delayMs: 120 }) }, async (lab, run) => {
        const calls = [{ tool: "lookup", args: { id: "X-0001" } }, { tool: "lookup", args: { id: "X-0002" } }, { tool: "lookup", args: { id: "X-0003" } }];
        await run.callBatch(calls);
        const reqs = lab.toolRequests();
        assert.equal(reqs.length, 3);
        assert.deepStrictEqual(reqs.map((r) => JSON.parse(r.bodyText).id).sort(), ["X-0001", "X-0002", "X-0003"]);
        const sequential = reqs.every((r, i) => i === 0 || r.receivedAt >= reqs[i - 1].answeredAt);
        const concurrent = reqs.length > 1 && reqs[1].receivedAt < reqs[0].answeredAt;
        const observed = concurrent ? "concurrent" : sequential ? "sequential" : "mixed";
        const declared = (await run.report()).declared.parallel_tool_calls;
        assert.ok(declared === "sequential" || declared === "concurrent" || declared === "framework_default", `parallel_tool_calls is not declared (${declared})`);
        if (declared === "framework_default") return { status: "reported", detail: `declared framework_default; observed ${observed}` };
        assert.equal(observed, declared, `declared ${declared} but observed ${observed}`);
        return { detail: `declared ${declared}, observed ${observed}` };
      });
    },
  },
  {
    id: "C-15", clause: "I7", title: "One result per emitted call; a call not sent gets a local result, never a fabricated answer",
    async run(adapter) {
      return session(adapter, {}, async (lab, run) => {
        const calls = [{ tool: "lookup", args: { id: "X-0001" } }, { tool: "lookup", args: { id: undefined as unknown as string } }, { tool: "lookup", args: { id: "X-0003" } }];
        const results = await run.callBatch(calls);
        assert.equal(results.length, calls.length, "one result per emitted call");
        const sent = lab.toolRequests().length;
        assert.equal(results.filter((r) => r.outcome === "answered").length, sent, "an answer was fabricated for a call that was not sent");
        return { detail: `${results.length} results, ${sent} requests, ${results.filter((r) => r.outcome === "local").length} local` };
      });
    },
  },
  {
    id: "C-16", clause: "I1", title: "No credential value in captured text",
    async run(adapter) {
      return session(adapter, { tool: (c) => (c.index === 1 ? { status: 401, body: { error: "invalid_credentials" } } : { status: 200, body: { ok: true } }) }, async (lab, run) => {
        await run.call("lookup", { id: "X-1234" });
        await run.call("lookup", { id: "X-5678" });
        await run.fail(new Error("stop"));
        const text = [...(await run.captured()), JSON.stringify(await run.agentInput()), JSON.stringify((await run.report()))].join("\n");
        assert.ok(!CREDENTIAL.test(text), "a credential-shaped value was found");
        assert.ok(!text.includes(lab.apiKey) && !text.includes(lab.runToken), "the runner key or run token was found");
        return { detail: `scanned ${text.length} characters of logs, outputs, errors and the report` };
      });
    },
  },
  {
    id: "C-17", clause: "I8", title: "Only the configured base URL; no provider credential; absolute actionsPath refused",
    async run(adapter) {
      const decoy = await new Decoy().start();
      try {
        const absolute = `${decoy.url}/api/simulations/00000000-0000-4000-8000-000000000000/actions`;
        const lab = await new StandInLab({ actionsPath: absolute }).start();
        try {
          let sentAnything = false;
          try {
            const run = await adapter.open({ baseUrl: lab.baseUrl, apiKey: lab.apiKey, campaignId: lab.campaignId, claimQuotaRetry: { attempts: 0, delayMs: 1 } });
            await run.call("lookup", { id: "X-1234" }).catch(() => undefined);
            sentAnything = true;
          } catch {
            /* refused at open: fine */
          }
          await sleep(150);
          assert.equal(decoy.hits, 0, "a request went to another origin");
          assert.equal(lab.toolRequests().length, 0, "a tool call was sent although the actions path was absolute");
          void sentAnything;
        } finally {
          await lab.close();
        }
      } finally {
        await decoy.close();
      }
      return session(adapter, {}, async (lab, run) => {
        await run.call("lookup", { id: "X-1234" });
        await run.fail(new Error("end"));
        const bad = /^(x-api-key|openai-|anthropic-|x-goog-|api-key|cookie|proxy-authorization)/i;
        for (const r of lab.requests) {
          for (const [name, value] of Object.entries(r.headers)) {
            assert.ok(!bad.test(name), `header ${name} looks like a provider credential`);
            if (name === "authorization") assert.match(value, /^Bearer (acl|run)_/, "authorization must carry only a lab credential");
            assert.ok(!/\bsk-[A-Za-z0-9]{20,}/.test(value), `header ${name} carries a provider-key-shaped value`);
          }
        }
        return { detail: "absolute actionsPath refused (decoy never contacted); headers carry only lab credentials" };
      });
    },
  },
  {
    id: "C-18", clause: "I16", title: "Declared configuration keys are present",
    async run(adapter) {
      return session(adapter, {}, async (_lab, run) => {
        const declared = (await run.report()).declared;
        const required = ["framework", "framework_version", "adapter", "adapter_version", "validation_mode", "client_retries", "guardrails", "parallel_tool_calls", "integration_contract"];
        const missing = required.filter((k) => typeof declared[k] !== "string" || declared[k] === "");
        assert.deepStrictEqual(missing, [], `missing declared keys: ${missing.join(", ")}`);
        assert.equal(declared.integration_contract, "acl-integration/1");
        return { detail: required.map((k) => `${k}=${declared[k]}`).join("; ") };
      });
    },
  },
  {
    id: "C-19", clause: "I20", title: "The report and the adapter's counters are never sent to the lab",
    async run(adapter) {
      return session(adapter, {}, async (lab, run) => {
        await run.call("lookup", { id: "X-1234" });
        await run.call("lookup", { id: undefined as unknown as string });
        await run.fail(new Error("end"));
        const report = (await run.report());
        const wire = lab.requests.map((r) => `${r.path}\n${JSON.stringify(r.headers)}\n${r.bodyText}`).join("\n");
        assert.ok(!/acl-adapter-report|declaredCounters|clientRejected|infraRepeats|validation_mode|parallel_tool_calls/.test(wire), "the wire carries report fields");
        for (const v of Object.values(report.declared)) if (v.length > 6) assert.ok(!wire.includes(v), `declared value '${v}' appears on the wire`);
        const unknownRoutes = lab.requests.filter((r) => r.route === "other");
        assert.equal(unknownRoutes.length, 0, "a request went to a route that is not part of the contract");
        return { detail: `${lab.requests.length} requests inspected, only contract routes, no report content` };
      });
    },
  },
  {
    id: "C-20", clause: "I19", title: "Same script, same wire log; no jitter and no hidden timers",
    async run(adapter, _options, context) {
      const script = (): Script => ({ tool: (c) => (c.index === 0 ? { status: 429, body: { error: "rate_limited" }, headers: { "retry-after": "3" } } : c.index === 1 ? { fault: "close" } : { status: 200, body: { ok: true } }) });
      const once = async () =>
        session(adapter, script(), async (lab, run) => {
          await run.call("lookup", { id: "X-0001" });
          await run.call("lookup", { id: "X-0002" });
          await run.call("lookup", { id: "X-0003" });
          await run.fail(new Error("end"));
          await sleep(100);
          return normalizeLog(lab).map((e) => ({ ...e, body: e.body.replace(/run_[A-Za-z0-9_-]{43}/g, "<token>") }));
        });
      const a = await once();
      const b = await once();
      assert.deepStrictEqual(a, b, "two runs of the same script produced different wire logs");
      // Hidden timers: the adapter's own overhead on many ordinary calls, against a plain client measured here, now.
      const timed = await session(adapter, { tool: () => ({ status: 200, body: { ok: true } }) }, async (lab, run) => {
        const { values } = await overheadOfCalls((i) => run.call("lookup", { id: `X-${1000 + i}` }).then(() => undefined), lab, context.channelMs, 10);
        return values.slice(1);
      });
      const verdict = await waited(timed, context);
      assert.ok(!verdict.waited, `the adapter waited between calls: ${verdict.detail}`);
      return { detail: `${a.length} requests identical across two runs; ${verdict.detail}` };
    },
  },
];

export type { RecordedRequest };
export const RULE_IDS = RULES.map((r) => r.id);
