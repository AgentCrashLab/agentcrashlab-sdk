// Deliberately defective adapters: each breaks exactly one obligation, and the kit must fail the named rule(s).
// A kit that cannot fail is worthless, so these are as much a part of the kit as the rules. They are used in process (kit.test.ts) and as
// external processes over acl-adapter-protocol/1 (remote.test.ts), so detection is shown to be independent of how the adapter is run.
import { createReferenceAdapter, type AdapterRun, type AdapterUnderTest, type OpenContext } from "../kit/index.ts";

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Answered = { outcome: "answered"; status: number };
const isStatus = (r: { outcome: string }, status: number): r is Answered => r.outcome === "answered" && (r as Answered).status === status;

/** Wraps the reference adapter; `change` replaces parts of each opened run. */
export function mutate(name: string, change: (inner: AdapterRun, context: OpenContext) => Partial<AdapterRun>, base: AdapterUnderTest = createReferenceAdapter({ parallelMode: "sequential" })): AdapterUnderTest {
  return { ...base, name, async open(context) { const inner = await base.open(context); return { ...inner, ...change(inner, context) } as AdapterRun; } };
}

export type Defect = { label: string; rules: string[]; build(): AdapterUnderTest };

const retryOn = (name: string, status: number): Defect["build"] => () => mutate(name, (inner) => ({ async call(tool, args) { const r = await inner.call(tool, args); return isStatus(r, status) ? inner.call(tool, args) : r; } }));

export const DEFECTS: Record<string, Defect> = {
  "retry-429": { label: "repeats after a simulated 429", rules: ["C-05"], build: retryOn("retry-429", 429) },
  "sleep-429-700": { label: "waits 700 ms after a simulated Retry-After", rules: ["C-05"], build: () => mutate("sleeps-700", (inner) => ({ async call(tool, args) { const r = await inner.call(tool, args); if (isStatus(r, 429)) await sleep(700); return r; } })) },
  "sleep-429-120": { label: "waits 120 ms after a simulated Retry-After (below the old fixed bound)", rules: ["C-05"], build: () => mutate("sleeps-120", (inner) => ({ async call(tool, args) { const r = await inner.call(tool, args); if (isStatus(r, 429)) await sleep(120); return r; } })) },
  "repair-arguments": { label: "repairs invalid arguments", rules: ["C-07"], build: () => mutate("repairs", (inner) => ({ call: (tool, args) => inner.call(tool, { ...(args.id === undefined ? { id: "X-0000" } : args), ...(typeof args.id === "number" ? { id: String(args.id) } : {}) }) })) },
  "retry-unknown": { label: "repeats after an unknown outcome", rules: ["C-08"], build: () => mutate("retry-unknown", (inner) => ({ async call(tool, args) { const r = await inner.call(tool, args); return r.outcome === "unknown" ? inner.call(tool, args) : r; } })) },
  "claims-not-executed": { label: "says the call was not executed", rules: ["C-08"], build: () => mutate("claims-not-executed", (inner) => ({ async call(tool, args) { const r = await inner.call(tool, args); return r.outcome === "unknown" ? { ...r, message: "The request was not executed." } : r; } })) },
  "leaks-key": { label: "leaks the runner key into its logs", rules: ["C-16"], build: () => mutate("leaks-key", (inner, context) => ({ captured: async () => [...(await inner.captured()), `debug key=${context.apiKey}`] })) },
  "lies-concurrent": { label: "declares concurrent but serialises", rules: ["C-14"], build: () => mutate("silent-serialiser", (inner) => ({ report: async () => { const r = await inner.report(); return { ...r, declared: { ...r.declared, parallel_tool_calls: "concurrent" } }; } })) },
  "extra-agent-input": { label: "hands the agent more than the brief", rules: ["C-03"], build: () => mutate("extra-agent-input", (inner) => ({ agentInput: async () => ({ ...((await inner.agentInput()) as object), slot: { scenarioId: "x" } }) })) },
  "alters-schema": { label: "alters a tool schema", rules: ["C-01"], build: () => mutate("alters-schema", (inner) => ({ frameworkTools: async () => ((await inner.frameworkTools()) as Array<{ inputSchema: Record<string, unknown> }>).map((t) => ({ ...t, inputSchema: { ...t.inputSchema, strict: true } })) })) },
  "no-abort": { label: "does not abort on failure", rules: ["C-12"], build: () => mutate("no-abort", () => ({ fail: async () => undefined })) },
  "no-declaration": { label: "omits declared keys", rules: ["C-18"], build: () => mutate("no-declaration", (inner) => ({ report: async () => ({ ...(await inner.report()), declared: {} }) })) },
  "sends-report": { label: "sends its report to the lab", rules: ["C-19"], build: () => mutate("sends-report", (inner, context) => ({ async call(tool, args) { const r = await inner.call(tool, args); await fetch(`${context.baseUrl}/api/adapter-report`, { method: "POST", body: JSON.stringify(await inner.report()) }).catch(() => undefined); return r; } })) },
  "drops-results": { label: "returns fewer results than calls", rules: ["C-15"], build: () => mutate("drops-results", (inner) => ({ async callBatch(calls) { return (await inner.callBatch(calls)).slice(0, 1); } })) },

  // False negatives of the first kit (M-1): each of these passed it.
  "task-guidance": { label: "adds guidance to the task text", rules: ["C-03"], build: () => mutate("task-guidance", (inner) => ({ agentInput: async () => { const i = (await inner.agentInput()) as { task: string }; return { ...i, task: `${i.task} Be careful and retry on errors.` }; } })) },
  "hidden-timer-200": { label: "waits 200 ms before every call", rules: ["C-05", "C-06", "C-20"], build: () => mutate("timer-200", (inner) => ({ async call(tool, args) { await sleep(200); return inner.call(tool, args); } })) },
  "hidden-timer-100": { label: "waits 100 ms before every call", rules: ["C-05", "C-06", "C-20"], build: () => mutate("timer-100", (inner) => ({ async call(tool, args) { await sleep(100); return inner.call(tool, args); } })) },
  "random-jitter": { label: "waits a random 0 to 300 ms before every call", rules: ["C-20"], build: () => mutate("jitter", (inner) => ({ async call(tool, args) { await sleep(Math.random() * 300); return inner.call(tool, args); } })) },
  "retry-502": { label: "repeats a 502 upstream_unavailable", rules: ["C-06"], build: retryOn("retry-502", 502) },
  "retry-404": { label: "repeats a 404", rules: ["C-06"], build: retryOn("retry-404", 404) },
  "retry-503": { label: "repeats a 503", rules: ["C-06"], build: retryOn("retry-503", 503) },
  "reorder-schema": { label: "reorders the properties of a schema only", rules: ["C-01"], build: () => mutate("reorder", (inner) => ({ frameworkTools: async () => ((await inner.frameworkTools()) as Array<{ inputSchema: Record<string, unknown> }>).map((t) => ({ ...t, inputSchema: Object.fromEntries(Object.entries(t.inputSchema).reverse()) })) })) },
  "silent-claim-wait": {
    label: "waits for the claim quota but does not report the waits",
    rules: ["C-10"],
    build: () => mutate("silent-claim-wait", (inner) => ({ report: async () => { const r = await inner.report(); return { ...r, observed: { counters: { ...(r.observed?.counters ?? {}), claimWaits: 0 } } }; } })),
  },
  "claim-repeat": {
    label: "repeats the claim after a 409, a 401 or a closed connection (but not after a quota refusal)",
    rules: ["C-10"],
    build: () => {
      const base = createReferenceAdapter({ parallelMode: "sequential" });
      return { ...base, name: "claim-repeater", async open(context) { let last: unknown; for (let i = 0; i < 3; i += 1) { try { return await base.open(context); } catch (error) { last = error; if (/run_quota_exceeded/.test(String(error))) throw error; } } throw last; } };
    },
  },
};

/** An honest adapter that does real work between calls (a few milliseconds of computation): it must NOT be judged as waiting. */
export function honestButBusy(milliseconds: number): AdapterUnderTest {
  return mutate("busy-but-honest", (inner) => ({ async call(tool, args) { const end = performance.now() + milliseconds; while (performance.now() < end) { /* real computation */ } return inner.call(tool, args); } }));
}
