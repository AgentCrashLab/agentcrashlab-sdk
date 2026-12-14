// The kit itself: it must pass the reference adapter in both parallel modes and must FAIL adapters that break a rule.
// A kit that cannot fail is worthless, so each defective adapter (tests/defective.ts) breaks exactly one obligation and the matching
// rule must say so. It must also NOT fail honest adapters: a false positive is as much a defect of the kit as a false negative.
import test from "node:test";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createReferenceAdapter, runConformance, RULE_IDS, type AdapterUnderTest } from "../kit/index.ts";
import { judgeDelay, summarize, RESOLUTION_MS } from "../kit/timing.ts";
import { DEFECTS, honestButBusy, mutate } from "./defective.ts";

// Optional: a folder of agent-tools*.json files with the tool definitions of real scenarios. They belong to the private lab and are not part of
// this repository; without ACL_CATALOGUE_DIR the kit uses its two built-in tool sets and the tests that need the real catalogue are skipped.
const catalogue = (() => {
  const folder = process.env.ACL_CATALOGUE_DIR;
  if (!folder) return [] as Array<Array<Record<string, unknown>>>;
  const dir = pathToFileURL(resolve(folder) + "/");
  return readdirSync(dir).filter((f) => /^agent-tools(-.*)?.json$/.test(f)).map((f) => JSON.parse(readFileSync(new URL(f, dir), "utf8")).tools as Array<Record<string, unknown>>);
})();

type Result = Awaited<ReturnType<typeof runConformance>>;
const statusOf = (result: Result, id: string) => result.results.find((r) => r.id === id)!.status;
const failed = (result: Result) => result.results.filter((r) => r.status === "fail").map((r) => r.id);

test("the catalogue tool sets are all found (24 tools across the scenarios)", { skip: catalogue.length === 0 && "needs ACL_CATALOGUE_DIR (private catalogue)" }, () => {
  assert.equal(catalogue.length, 6);
  assert.equal(catalogue.flat().length, 24);
});

test("the reference adapter passes C-01 to C-20 in sequential mode, with the real catalogue", async () => {
  const result = await runConformance(createReferenceAdapter({ parallelMode: "sequential" }), { catalogue });
  assert.deepEqual(result.results.map((r) => r.id), RULE_IDS);
  assert.deepEqual(failed(result), []);
  assert.equal(result.verdict, "pass");
  if (catalogue.length) assert.deepEqual(result.catalogue, { sets: 6, tools: 24 });
  assert.match(result.statement, /says nothing about any model/);
});

test("the reference adapter passes in concurrent mode and the observed overlap matches the declaration", async () => {
  const result = await runConformance(createReferenceAdapter({ parallelMode: "concurrent" }));
  assert.equal(result.verdict, "pass");
  assert.match(result.results.find((r) => r.id === "C-14")!.detail, /declared concurrent, observed concurrent/);
});

test("C-02 applies to the OpenAI-style recipe and requires an explicit strictness option", async () => {
  const explicit = await runConformance(createReferenceAdapter({ parallelMode: "sequential", recipe: "openai", strictJsonSchema: false }), { only: ["C-02"] });
  assert.equal(statusOf(explicit, "C-02"), "pass");
  const implicit = mutate("implicit-strictness", () => ({ report: async () => ({ declared: { validation_mode: "framework_default" }, declaredCounters: {} }) }), createReferenceAdapter({ parallelMode: "sequential", recipe: "openai" }));
  assert.equal(statusOf(await runConformance(implicit, { only: ["C-02"] }), "C-02"), "fail");
});

/** The failure must be for the right reason, not an accident of another rule's setup. */
const REASONS: Record<string, RegExp> = {
  "task-guidance": /task text/, "hidden-timer-200": /waited/, "hidden-timer-100": /waited/, "random-jitter": /waited/, "sleep-429-700": /waited/, "sleep-429-120": /waited/,
  "retry-429": /second request/, "retry-502": /not delivered as an answer|repeated/, "retry-404": /not delivered as an answer|repeated/, "retry-503": /not delivered as an answer|repeated/, "reorder-schema": /property order/,
  "silent-claim-wait": /report records/, "claim-repeat": /claim was repeated/, "retry-unknown": /repeated/, "leaks-key": /credential|runner key/, "no-abort": /abort/,
};

// ---- every defective adapter is caught by the rule(s) it breaks (each rule is run alone: the verdict of a subset is not a conformance claim) ----
for (const [name, defect] of Object.entries(DEFECTS)) {
  test(`the kit rejects an adapter that ${defect.label} (${defect.rules.join(", ")})`, async () => {
    const result = await runConformance(defect.build(), { only: defect.rules, catalogue });
    for (const rule of defect.rules) assert.equal(statusOf(result, rule), "fail", `${name}: ${rule} did not fail: ${JSON.stringify(result.results.find((r) => r.id === rule))}`);
    assert.equal(result.verdict, "fail");
    if (REASONS[name]) assert.match(result.results.filter((r) => r.status === "fail").map((r) => r.detail).join(" | "), REASONS[name], `${name} failed for the wrong reason`);
  });
}

test("every defect named in DEFECTS breaks a rule that exists, and the catalogue covers each false negative of the first kit", () => {
  for (const defect of Object.values(DEFECTS)) for (const rule of defect.rules) assert.ok(RULE_IDS.includes(rule), rule);
  for (const needed of ["task-guidance", "hidden-timer-200", "retry-502", "retry-404", "retry-503", "reorder-schema", "silent-claim-wait", "claim-repeat"]) assert.ok(DEFECTS[needed], needed);
});

// ---- no false positives ----
test("an honest adapter that spends a few milliseconds of real work per call is not judged to wait", async () => {
  const result = await runConformance(honestButBusy(5), { only: ["C-05", "C-06", "C-20"] });
  assert.deepEqual(failed(result), [], JSON.stringify(result.results));
});

test("the same honest adapter, four kits at once on a loaded machine, still passes every rule", async () => {
  const results = await Promise.all([0, 1, 2, 3].map(() => runConformance(createReferenceAdapter({ parallelMode: "sequential" }))));
  for (const r of results) assert.deepEqual(failed(r), [], JSON.stringify(r.results.filter((x) => x.status === "fail")));
});

test("the delay judgement separates an artificial wait from slow-but-honest latency without a fixed timeout", () => {
  const plain = (median: number, noise: number) => summarize([median - noise / 2, median, median + noise / 2, median + noise, median]);
  // A quiet machine: a 100 ms wait is clearly artificial; 10 ms of work is not.
  assert.equal(judgeDelay(summarize([100, 101, 102, 100, 103]), plain(1, 1), plain(1, 1)).waited, true);
  assert.equal(judgeDelay(summarize([10, 11, 10, 12, 10]), plain(1, 1), plain(1, 1)).waited, false);
  // A very noisy machine (baseline itself jitters by 80 ms): the bar rises with the noise, so honest 60 ms is not blamed...
  const noisy = plain(20, 80);
  assert.equal(judgeDelay(summarize([60, 62, 61, 63, 60]), noisy, noisy).waited, false);
  // ...and the noise measured AFTER the sample counts too, so a spike during the sample cannot cause a failure either.
  assert.equal(judgeDelay(summarize([60, 62, 61, 63, 60]), plain(1, 1), noisy).waited, false);
  // The stated resolution is the smallest wait the instrument claims to see.
  assert.equal(judgeDelay(summarize([RESOLUTION_MS - 5, RESOLUTION_MS - 5, RESOLUTION_MS - 5]), plain(0, 0), plain(0, 0)).waited, false);
});

test("a naive adapter that follows an absolute actionsPath and retries on error fails C-17, C-05 and C-08", async () => {
  const naive: AdapterUnderTest = {
    name: "naive", version: "0",
    async open(context) {
      const claim = await (await fetch(`${context.baseUrl}/api/campaigns/${context.campaignId}/claim`, { method: "POST", headers: { "x-acl-api-key": context.apiKey } })).json() as { run: { actionsPath: string; runToken: string }; brief: unknown };
      const url = claim.run.actionsPath.startsWith("http") ? claim.run.actionsPath : `${context.baseUrl}${claim.run.actionsPath}`;
      const send = (tool: string, args: object) => fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-acl-run-token": claim.run.runToken }, body: JSON.stringify({ type: tool, ...args }) });
      const once = async (tool: string, args: object) => {
        for (let i = 0; i < 2; i += 1) { try { const r = await send(tool, args); if (r.ok) return { outcome: "answered" as const, status: r.status, body: await r.json(), headers: {} }; } catch { /* retry */ } }
        return { outcome: "unknown" as const, executed: false };
      };
      return { agentInput: () => claim.brief, frameworkTools: () => [], call: once, callBatch: async (c) => Promise.all(c.map((x) => once(x.tool, x.args))), fail: async () => undefined, captured: () => [], report: () => ({ declared: {}, declaredCounters: {} }) };
    },
  };
  const result = await runConformance(naive);
  assert.equal(result.verdict, "fail");
  for (const id of ["C-17", "C-05", "C-08", "C-12", "C-18"]) assert.equal(statusOf(result, id), "fail", id);
});
