import { RULES, type KitContext, type KitOptions, type RuleResult } from "./rules.ts";
import { measureBaseline } from "./timing.ts";
import type { AdapterUnderTest } from "./adapter.ts";

export type { AdapterUnderTest, AdapterRun, AdapterResult, OpenContext, AdapterReportView, MaybePromise } from "./adapter.ts";
export type { KitOptions, RuleResult, RuleStatus } from "./rules.ts";
export { RULES, RULE_IDS } from "./rules.ts";
export { StandInLab, Decoy, DEFAULT_TOOLS } from "./standin.ts";
export { createReferenceAdapter } from "./reference-adapter.ts";
export { launchExternalAdapter, type ExternalAdapter, type ExternalAdapterSpec } from "./remote.ts";
export { serveAdapter, runAdapterServer } from "./serve.ts";
export { ADAPTER_PROTOCOL, ProtocolError } from "./protocol.ts";

export type ConformanceResult = {
  schema: "acl-conformance-result/1";
  contract: "acl-integration/1";
  adapter: { name: string; version: string };
  results: RuleResult[];
  /** How many tool-definition sets beyond the kit's two built-in ones were compared by C-01 (the real catalogue has 6 sets, 24 tools). */
  catalogue: { sets: number; tools: number };
  verdict: "pass" | "fail";
  /** What this result is, and is not. Always present. */
  statement: string;
};

const STATEMENT =
  "The adapter behaves per the contract in this controlled test, against a scripted stand-in lab on loopback. This says nothing about any model or agent, " +
  "nothing about a real evaluation, and does not make an external evaluation verified or comparable. Rules marked 'reported' list a declared configuration; they are not failures.";

/** Runs C-01 to C-20 against an adapter. Never calls a model or a real lab. A rule that throws is a failure with the reason. */
export async function runConformance(adapter: AdapterUnderTest, options: KitOptions = {}): Promise<ConformanceResult> {
  const results: RuleResult[] = [];
  const selected = options.only ? RULES.filter((rule) => options.only!.includes(rule.id)) : RULES;
  if (options.only && selected.length !== new Set(options.only).size) throw new Error("KitOptions.only names a rule that does not exist");
  const context: KitContext = { baseline: await measureBaseline(), channelMs: (await adapter.channelOverheadMs?.()) ?? 0 };
  for (const rule of selected) {
    try {
      const outcome = await rule.run(adapter, options, context);
      results.push({ id: rule.id, title: rule.title, clause: rule.clause, status: outcome.status ?? "pass", detail: outcome.detail });
    } catch (error) {
      results.push({ id: rule.id, title: rule.title, clause: rule.clause, status: "fail", detail: error instanceof Error ? error.message.split("\n")[0] : String(error) });
    }
  }
  return {
    schema: "acl-conformance-result/1",
    contract: "acl-integration/1",
    adapter: { name: adapter.name, version: adapter.version },
    results,
    catalogue: { sets: options.catalogue?.length ?? 0, tools: (options.catalogue ?? []).reduce((n, set) => n + set.length, 0) },
    verdict: results.some((r) => r.status === "fail") ? "fail" : "pass",
    statement: STATEMENT,
  };
}
