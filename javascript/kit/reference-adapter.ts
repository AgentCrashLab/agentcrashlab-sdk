// The reference adapter: the SDK wired to the kit's interface, with no framework and no model. It is what a framework recipe
// would wrap. It declares its configuration and exposes no option that changes how the lab's answers are handled.
import { AclLab, AclSdkError, SDK_VERSION, type AclRun, type CallOutcome } from "../src/index.ts";
import type { AdapterResult, AdapterRun, AdapterUnderTest, OpenContext } from "./adapter.ts";

export type ReferenceOptions = { parallelMode: "sequential" | "concurrent"; recipe?: string; strictJsonSchema?: boolean };

export function createReferenceAdapter(options: ReferenceOptions = { parallelMode: "sequential" }): AdapterUnderTest {
  return {
    name: "acl-js-reference",
    version: SDK_VERSION,
    recipe: options.recipe,
    async open(context: OpenContext): Promise<AdapterRun> {
      const lab = new AclLab({ baseUrl: context.baseUrl, apiKey: context.apiKey, allowInsecureLoopback: true, timeoutMs: 2000 });
      const captured: string[] = [];
      const counters: Record<string, number> = {};
      const run: AclRun = await lab.claim(context.campaignId, { quotaRetry: context.claimQuotaRetry }).catch((error: unknown) => {
        captured.push(String(error));
        throw error;
      });
      const declared = {
        framework: "none-reference",
        framework_version: "n/a",
        adapter: "acl-js-reference",
        adapter_version: SDK_VERSION,
        integration_contract: "acl-integration/1",
        validation_mode: options.recipe === "openai" ? `strict_json_schema=${options.strictJsonSchema === true}` : "framework_default",
        client_retries: "none",
        guardrails: "none",
        parallel_tool_calls: options.parallelMode,
        adapter_added_tools: "none",
      };
      const toAdapterResult = (result: CallOutcome): AdapterResult => {
        captured.push(JSON.stringify(result));
        if (result.outcome === "local") {
          counters.clientRejected = (counters.clientRejected ?? 0) + 1;
          return { outcome: "local", reason: result.reason };
        }
        return result as AdapterResult;
      };
      return {
        agentInput: () => run.brief,
        frameworkTools: () => structuredClone(run.brief.tools) as unknown[],
        call: async (tool, args) => toAdapterResult(await run.attemptTool(tool, args)),
        async callBatch(calls) {
          const items = await run.callTools(calls, options.parallelMode);
          return items.map((item) => toAdapterResult(item.result));
        },
        async fail(error) {
          captured.push(error.message);
          try {
            await run.abort();
          } catch (abortError) {
            if (abortError instanceof AclSdkError) captured.push(abortError.message);
          }
        },
        captured: () => captured,
        report() {
          const report = lab.report(declared, { declaredCounters: counters });
          return { declared: report.declared, declaredCounters: report.declaredCounters, observed: { counters: report.observed.counters } };
        },
      };
    },
  };
}
