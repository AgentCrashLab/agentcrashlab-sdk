import { AclConfigError, AclSdkError, AclTransportError, AclUsageError } from "./errors.ts";
import { classifyAgentAnswer, runEndedBy } from "./classify.ts";
import type { EventLog } from "./log.ts";
import { resolveActionsPath } from "./url.ts";
import type { BatchItem, Brief, CallOutcome, Json, LocalResult, ParallelMode, ResponseHeaders, SafeRepeat, ToolResult, WorkItem } from "./types.ts";

/** The raw reference client (client/acl-client.mjs), guarded by the lab object. Only the methods a run uses. */
export interface RawClient {
  callTool(run: { actionsPath: string; runToken: string }, tool: string, args?: unknown): Promise<{ status: number; body: unknown; headers: ResponseHeaders }>;
  reissueToken(campaignId: string, slotId: string): Promise<WorkItem>;
  abortRun(campaignId: string, slotId: string): Promise<{ alreadyClosed: boolean }>;
}

export type RunState = "open" | "ended" | "aborted" | "dead";

/** Throws unless `value` survives JSON.stringify unchanged in meaning: no undefined, NaN, Infinity, functions, symbols, bigint, cycles. */
function assertJsonFaithful(value: unknown, path: string, seen: Set<object>): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new AclUsageError("unrepresentable_argument", `Argument ${path} is not a finite number. Nothing was sent.`);
    return;
  }
  if (typeof value === "object") {
    if (seen.has(value)) throw new AclUsageError("unrepresentable_argument", `Argument ${path} contains a cycle. Nothing was sent.`);
    seen.add(value);
    if (Array.isArray(value)) value.forEach((item, index) => assertJsonFaithful(item, `${path}[${index}]`, seen));
    else {
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) throw new AclUsageError("unrepresentable_argument", `Argument ${path} is not a plain object. Nothing was sent.`);
      for (const [key, item] of Object.entries(value)) assertJsonFaithful(item, `${path}.${key}`, seen);
    }
    seen.delete(value);
    return;
  }
  throw new AclUsageError("unrepresentable_argument", `Argument ${path} cannot be represented in JSON (${typeof value}). Nothing was sent.`);
}

const UNKNOWN_NOTE = "The lab may or may not have executed this call. It was not repeated. Check the effect through another tool call only if your agent's task allows it.";

/**
 * One claimed run. The agent holds only `brief` and `callTool`. The run token lives in a private field, is never returned,
 * never logged and never serialised. Obligations: one POST per call, answers returned unchanged, no retry, no wait, no repair.
 */
export class AclRun {
  readonly brief: Brief;
  readonly runId: string;
  readonly expiresAt: number;
  /** Position of this run among the runs of its lab object (1, 2, ...). Concurrency is measured per ordinal. */
  readonly ordinal: number;
  #token: string;
  #actionsUrl: string;
  readonly #campaignId: string;
  readonly #slotId: string;
  readonly #client: RawClient;
  readonly #log: EventLog;
  readonly #base: string;
  #state: RunState = "open";
  #calls = 0;

  constructor(args: { work: WorkItem; client: RawClient; log: EventLog; base: string; ordinal: number }) {
    const { work } = args;
    this.#client = args.client;
    this.#log = args.log;
    this.#base = args.base;
    this.ordinal = args.ordinal;
    this.#campaignId = work.campaignId;
    this.#slotId = work.slot.id;
    this.#token = work.run.runToken;
    this.#actionsUrl = work.run.actionsPath;
    resolveActionsPath(args.base, work.run.actionsPath);
    this.runId = work.run.id;
    this.expiresAt = work.run.expiresAt;
    // The agent gets the brief and nothing else (I3): a deep, frozen copy of exactly what the lab sent, every field of it.
    this.brief = deepFreeze(structuredClone(work.brief)) as Brief;
    this.#log.stats(this.ordinal);
  }

  get state(): RunState {
    return this.#state;
  }
  get callCount(): number {
    return this.#calls;
  }

  /** Control-plane identifiers, for the adapter and never for the agent (the scenario id is deliberately absent). */
  controlRef(): { campaignId: string; slotId: string; runId: string } {
    return { campaignId: this.#campaignId, slotId: this.#slotId, runId: this.runId };
  }

  #refuse(tool: string, error: unknown): never {
    this.#log.push({ plane: "agent", op: "tool", run: this.ordinal, tool: typeof tool === "string" ? tool : "?", outcome: "refused_locally", detail: (error as { code?: string }).code });
    throw error;
  }

  /**
   * One tool call. Exactly one POST to the lab's actions route. The answer is returned unchanged whatever its status.
   * A missing or unusable answer is returned as `unknown`, never repeated. Throws only when nothing was (or could be) sent;
   * use `attemptTool` or `callTools` to receive that case as a value instead.
   */
  async callTool(tool: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    try {
      if (this.#state !== "open") throw new AclUsageError("run_not_open", `This run is ${this.#state}. Nothing was sent.`);
      if (typeof tool !== "string" || tool.length === 0) throw new AclUsageError("invalid_tool", "tool must be a non-empty string. Nothing was sent.");
      if (args === null || typeof args !== "object" || Array.isArray(args)) throw new AclUsageError("unrepresentable_argument", "Arguments must be a JSON object. Nothing was sent.");
      if (Object.prototype.hasOwnProperty.call(args, "type")) throw new AclUsageError("argument_named_type", "The wire format reserves the key `type` for the tool name; an argument with that name cannot be sent unchanged. Nothing was sent.");
      assertJsonFaithful(args, "args", new Set());
      resolveActionsPath(this.#base, this.#actionsUrl);
    } catch (error) {
      return this.#refuse(tool, error);
    }
    this.#calls += 1;
    this.#log.begin(this.ordinal);
    try {
      let raw: { status: number; body: unknown; headers: ResponseHeaders };
      try {
        raw = await this.#client.callTool({ actionsPath: this.#actionsUrl, runToken: this.#token }, tool, args);
      } catch (error) {
        const reason = error instanceof AclTransportError ? error.reason : "internal_error";
        this.#log.push({ plane: "agent", op: "tool", run: this.ordinal, tool, outcome: "unknown", detail: reason });
        return { outcome: "unknown", failureClass: "F4", reason, note: UNKNOWN_NOTE };
      }
      const parsedAsJson = typeof raw.body !== "string" && raw.body !== undefined;
      const verdict = classifyAgentAnswer(raw.status, raw.body as Json, parsedAsJson);
      if (verdict.kind === "unknown") {
        this.#log.push({ plane: "agent", op: "tool", run: this.ordinal, tool, status: raw.status, outcome: "unknown", detail: verdict.reason });
        return { outcome: "unknown", failureClass: "F4", reason: verdict.reason, observedStatus: raw.status, note: UNKNOWN_NOTE };
      }
      const body = raw.body as Json;
      const ended = runEndedBy(raw.status, body, tool);
      if (ended) this.#state = "ended";
      else if (raw.status === 401 && this.#state === "open") this.#state = "dead"; // a bad credential is final: the token is closed, expired or replaced
      this.#log.push({ plane: "agent", op: "tool", run: this.ordinal, tool, status: raw.status, outcome: "answered" });
      return { outcome: "answered", status: raw.status, body, headers: raw.headers, failureClass: verdict.failureClass, runEnded: ended };
    } finally {
      this.#log.end(this.ordinal);
    }
  }

  /**
   * Like `callTool`, but a call the SDK refuses to send comes back as a `local` value instead of an exception. It never throws for
   * anything that happened before the request left; the three outcomes (answered, unknown, local) are distinct and exhaustive.
   */
  async attemptTool(tool: string, args: Record<string, unknown> = {}): Promise<CallOutcome> {
    try {
      return await this.callTool(tool, args);
    } catch (error) {
      if (error instanceof AclUsageError || error instanceof AclConfigError) {
        const local: LocalResult = { outcome: "local", failureClass: "F5", sent: false, reason: error.code, message: error.message };
        return local;
      }
      // Not a refusal the SDK recognises: whether the request left is not known, so it is an unknown outcome, never a lost entry.
      const unknown: CallOutcome = { outcome: "unknown", failureClass: "F4", reason: error instanceof AclSdkError ? error.code : "internal_error", note: UNKNOWN_NOTE };
      return unknown;
    }
  }

  /**
   * Several calls the model emitted in one turn. The mode is declared by the caller and is what the adapter does:
   * "sequential" sends each after the previous answer; "concurrent" sends all at once. There is no default and no fallback.
   * It never throws because of one call: every call yields one item, in emission order, carrying its own index, tool and outcome
   * (answered, unknown or local). An answer already received is never discarded because another call failed.
   */
  async callTools(calls: Array<{ tool: string; args?: Record<string, unknown> }>, mode: ParallelMode): Promise<BatchItem[]> {
    if (mode !== "sequential" && mode !== "concurrent") throw new AclUsageError("mode_required", "mode must be 'sequential' or 'concurrent'. Nothing was sent.");
    if (!Array.isArray(calls)) throw new AclUsageError("invalid_calls", "calls must be an array. Nothing was sent.");
    this.#log.mode(this.ordinal, mode);
    const item = async (call: { tool: string; args?: Record<string, unknown> }, index: number): Promise<BatchItem> => ({ index, tool: call?.tool, result: await this.attemptTool(call?.tool, call?.args ?? {}) });
    if (mode === "concurrent") return Promise.all(calls.map((call, index) => item(call, index)));
    const items: BatchItem[] = [];
    for (const [index, call] of calls.entries()) items.push(await item(call, index));
    return items;
  }

  /**
   * Replaces a lost run token. Only possible before the agent's first call (the lab answers 409 run_already_started otherwise).
   * Safe to repeat after a transport failure when asked to: the end state is a valid token, and the old one dies.
   */
  async reissueToken(options: SafeRepeat = {}): Promise<void> {
    if (this.#state !== "open") throw new AclUsageError("run_not_open", `This run is ${this.#state}. Nothing was sent.`);
    if (this.#calls > 0) throw new AclUsageError("run_already_started", "The agent has already made a call; the lab refuses a new token after that. Nothing was sent.");
    const attempts = 1 + Math.max(0, Math.floor(options.repeatsOnTransportFailure ?? 0));
    for (let attempt = 1; ; attempt += 1) {
      try {
        const fresh = await this.#client.reissueToken(this.#campaignId, this.#slotId);
        resolveActionsPath(this.#base, fresh.run.actionsPath);
        this.#token = fresh.run.runToken;
        this.#actionsUrl = fresh.run.actionsPath;
        this.#log.push({ plane: "runner", op: "reissue", run: this.ordinal, status: 200, outcome: "answered", repeat: attempt > 1 ? "transport_repeat" : undefined });
        return;
      } catch (error) {
        if (error instanceof AclTransportError && attempt < attempts) {
          this.#log.push({ plane: "runner", op: "reissue", run: this.ordinal, outcome: "unknown", detail: error.reason });
          continue;
        }
        this.#log.push({ plane: "runner", op: "reissue", run: this.ordinal, outcome: error instanceof AclTransportError ? "unknown" : "error", detail: (error as { code?: string }).code });
        throw error;
      }
    }
  }

  /**
   * Gives the run up: the lab closes it, scores it as it stands and marks the slot abandoned. Safe to repeat after a transport
   * failure when asked to; a second answer of `run_not_open` then means the first attempt had already closed it.
   * Throws when the lab refuses (AclHttpError: the run stays open) or when no usable answer arrives (AclTransportError: unknown).
   */
  async abort(options: SafeRepeat = {}): Promise<{ alreadyClosed: boolean }> {
    if (this.#state === "aborted") return { alreadyClosed: true };
    const attempts = 1 + Math.max(0, Math.floor(options.repeatsOnTransportFailure ?? 0));
    let repeated = false;
    for (let attempt = 1; ; attempt += 1) {
      try {
        const answer = await this.#client.abortRun(this.#campaignId, this.#slotId);
        this.#state = "aborted";
        this.#log.push({ plane: "runner", op: "abort", run: this.ordinal, status: 200, outcome: "answered", repeat: repeated ? "transport_repeat" : undefined });
        return { alreadyClosed: answer.alreadyClosed };
      } catch (error) {
        if (error instanceof AclTransportError && attempt < attempts) {
          repeated = true;
          this.#log.push({ plane: "runner", op: "abort", run: this.ordinal, outcome: "unknown", detail: error.reason });
          continue;
        }
        const status = (error as { status?: number }).status;
        const code = (error as { errorCode?: string | null }).errorCode ?? (error as { code?: string }).code;
        if (status === 409 && code === "run_not_open") {
          this.#state = "aborted";
          this.#log.push({ plane: "runner", op: "abort", run: this.ordinal, status, outcome: "answered", detail: "run_not_open", repeat: repeated ? "transport_repeat" : undefined });
          return { alreadyClosed: true };
        }
        this.#log.push({ plane: "runner", op: "abort", run: this.ordinal, status, outcome: error instanceof AclTransportError ? "unknown" : "error", detail: code });
        throw error;
      }
    }
  }

  toJSON(): { runId: string; state: RunState } {
    return { runId: this.runId, state: this.#state };
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `AclRun { runId: '${this.runId}', state: '${this.#state}' }`;
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) deepFreeze(child);
  }
  return value;
}
