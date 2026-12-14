// The interface an adapter exposes to the conformance kit. An adapter is whatever code sits between an agent framework and the lab.
// The kit never calls a model: it drives the adapter with scripted tool calls, as a fake framework would.
//
// The same interface is spoken in two ways: in process (an object implementing it, JavaScript only) and over the documented
// acl-adapter-protocol/1 (an external process in any language; see protocol.ts and docs/contract/adapter-protocol.md).
// The rules cannot tell the two apart, so there is a single catalogue of rules and a single stand-in lab.

export type MaybePromise<T> = T | Promise<T>;

export type LocalResult = { outcome: "local"; reason: string };
export type AdapterResult = { outcome: "answered"; status: number; body: unknown; headers: Record<string, string>; [k: string]: unknown } | { outcome: "unknown"; [k: string]: unknown } | LocalResult;

export type AdapterReportView = {
  /** Declared settings (the keys of section 9 of the contract). */
  declared: Record<string, string>;
  /** Counters of events that never reached the lab (client rejections, repairs, retries, infrastructure repeats). */
  declaredCounters: Record<string, number>;
  /** What the adapter says it did, if it keeps such a record (for example claim waits). */
  observed?: { counters?: Record<string, number> };
};

export type OpenContext = {
  baseUrl: string;
  apiKey: string;
  campaignId: string;
  /** Offered to adapters that support the bounded, declared quota wait on claim. Adapters may ignore it. */
  claimQuotaRetry: { attempts: number; delayMs: number };
};

export interface AdapterRun {
  /** Exactly what the adapter hands to the agent. */
  agentInput(): MaybePromise<unknown>;
  /** The tool definitions handed to the framework, in the adapter's own envelope converted back to {name, description, inputSchema}. */
  frameworkTools(): MaybePromise<unknown[]>;
  /** One tool call emitted by the agent. */
  call(tool: string, args: Record<string, unknown>): Promise<AdapterResult>;
  /** Several calls emitted in one model turn; one result per call, in emission order. Uses the adapter's configured parallel mode. */
  callBatch(calls: Array<{ tool: string; args: Record<string, unknown> }>): Promise<AdapterResult[]>;
  /** The agent (or the framework) raised: the adapter must end the run. */
  fail(error: Error): Promise<void>;
  /** All text the adapter logged, put into prompts, tool outputs or error messages. */
  captured(): MaybePromise<string[]>;
  report(): MaybePromise<AdapterReportView>;
  /** Releases what the session holds. Optional; an external adapter process needs it. */
  close?(): Promise<void>;
}

export interface AdapterUnderTest {
  name: string;
  version: string;
  /** "openai" makes C-02 mandatory (the strictness option must be explicit). */
  recipe?: string;
  open(context: OpenContext): Promise<AdapterRun>;
  /**
   * Milliseconds the kit's own channel to the adapter adds to a call (zero for an object in this process). The kit subtracts it before
   * judging whether the adapter waited, so a slow control channel is never mistaken for a hidden timer.
   */
  channelOverheadMs?(): Promise<number>;
}
