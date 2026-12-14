import { AclClient, isClientHttpError, type ReferenceClient } from "./client-bridge.ts";
import { AclClaimError, AclConfigError, AclHttpError, AclTransportError, type Applied, type ClaimCleanup } from "./errors.ts";
import { hardenedFetch } from "./transport.ts";
import { assertUuid, validateBaseUrl } from "./url.ts";
import { EventLog } from "./log.ts";
import { AclRun, type RawClient } from "./run.ts";
import { buildReport, type AdapterReport, type DeclaredSettings, type ReportExtras } from "./report.ts";
import { TESTING_HOOKS, type TestingHooks } from "./internal.ts";
import type { AbortReport, ClaimOptions, Connection, ConnectionOptions, RunClosure, SafeRepeat, WorkItem } from "./types.ts";

const RUNNER_KEY = /^acl_[A-Za-z0-9_-]{43}$/;
const RUN_TOKEN = /^run_[A-Za-z0-9_-]{43}$/;
const PUBLIC_OPTIONS = new Set(["baseUrl", "apiKey", "timeoutMs", "maxResponseBytes", "allowInsecureLoopback"]);

export type AclLabOptions = {
  /** https URL of the lab. Plain http is accepted only on a loopback address (development). */
  baseUrl: string;
  /**
   * A runner key (`campaigns:run`). Never a control-plane key, never a provider credential. The text `acl_...` only says it is a lab key:
   * it does not show what the key may do. `connection({ requireRunnerOnly: true })` asks the lab.
   */
  apiKey: string;
  /** Per-request timeout in milliseconds (default 30000). A declared setting; there is no retry timer. */
  timeoutMs?: number;
  /** Largest accepted response body in bytes (default 1 MiB). */
  maxResponseBytes?: number;
  /** Set false to refuse plain http even on loopback. */
  allowInsecureLoopback?: boolean;
};

/** Maps the reference client's errors to the SDK's. Applied is what the lab guarantees about the operation's effect. */
function mapError(error: unknown): never {
  if (error instanceof AclConfigError || error instanceof AclTransportError || error instanceof AclHttpError) throw error;
  if (isClientHttpError(error)) {
    const status: number = error.status;
    const code: string | null = error.code ?? null;
    if (status >= 500 || code === null) throw new AclTransportError("non_lab_answer", true);
    const applied: Applied = "no";
    throw new AclHttpError(status, code, error.body, "F3", applied);
  }
  throw new AclTransportError("internal_error", true);
}

function guard(client: ReferenceClient): RawClient {
  const wrap = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    try {
      return await fn(...args);
    } catch (error) {
      return mapError(error);
    }
  };
  return {
    callTool: (run, tool, args) => client.callTool(run, tool, args).catch((error: unknown) => {
      // A complete answer is never an error here; only transport problems reach this point.
      if (error instanceof AclTransportError || error instanceof AclConfigError) throw error;
      throw new AclTransportError("internal_error", true);
    }),
    reissueToken: wrap((campaignId: string, slotId: string) => client.reissueToken(campaignId, slotId)),
    abortRun: () => Promise.reject(new AclTransportError("internal_error", true)), // replaced by AclLab: abort needs the lab's whole answer, which the reference client does not return
  };
}

function positiveInteger(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) throw new AclConfigError("invalid_option", `${name} must be a positive integer.`);
  return value;
}

/** Why a claimed work item cannot be used, or null when it can. Reasons are stable codes. */
function unusableReason(work: unknown): string | null {
  if (work === null || typeof work !== "object") return "malformed_work_item";
  const w = work as Partial<WorkItem>;
  if (typeof w.campaignId !== "string" || !w.slot || typeof w.slot.id !== "string" || !w.run || typeof w.run.id !== "string" || typeof w.run.runToken !== "string") return "malformed_work_item";
  if (!RUN_TOKEN.test(w.run.runToken)) return "invalid_run_token";
  if (!w.brief || typeof w.brief !== "object" || typeof w.brief.task !== "string" || !Array.isArray(w.brief.tools)) return "malformed_brief";
  try {
    assertUuid(w.campaignId, "campaignId");
    assertUuid(w.slot.id, "slotId");
  } catch {
    return "invalid_identifier";
  }
  return null;
}

/**
 * The runner-side entry point. It holds one runner key, never sends it to the agent plane, and never reveals it.
 * It makes exactly the requests it is asked to make: there is no background activity, no hidden timer and no retry,
 * except the declared options named on `claim`, `reissueToken` and `abort`.
 * The HTTP transport cannot be replaced through this API; see unsafe-testing.ts for the test-only hook and its warning.
 */
export class AclLab {
  readonly #base: string;
  readonly #key: string;
  readonly #fetch: ReturnType<typeof hardenedFetch>;
  readonly #raw: ReferenceClient;
  readonly #client: RawClient;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly log = new EventLog();
  readonly #runs: AclRun[] = [];
  #claimWaits = 0;

  constructor(options: AclLabOptions) {
    if (options === null || typeof options !== "object") throw new AclConfigError("invalid_options", "AclLab needs an options object.");
    for (const key of Object.keys(options)) {
      if (!PUBLIC_OPTIONS.has(key)) {
        throw new AclConfigError("unsupported_option", key === "fetch" || key === "sleep" ? `The option '${key}' is not part of the public API: the HTTP transport and timers cannot be replaced, because whatever replaces them receives the runner key and the run tokens.` : `Unsupported option '${key.slice(0, 40)}'.`);
      }
    }
    const hooks = ((options as unknown as Record<symbol, unknown>)[TESTING_HOOKS] ?? {}) as TestingHooks;
    const { base, origin } = validateBaseUrl(options.baseUrl, { allowInsecureLoopback: options.allowInsecureLoopback });
    if (typeof options.apiKey !== "string" || !RUNNER_KEY.test(options.apiKey)) throw new AclConfigError("invalid_api_key", "apiKey must be an acl_ key (acl_ followed by 43 characters).");
    this.#base = base;
    this.#key = options.apiKey;
    this.#fetch = hardenedFetch({ origin, fetchImpl: hooks.fetch, timeoutMs: positiveInteger(options.timeoutMs, "timeoutMs"), maxResponseBytes: positiveInteger(options.maxResponseBytes, "maxResponseBytes") });
    this.#raw = new AclClient({ baseUrl: base, apiKey: options.apiKey, fetch: this.#fetch });
    this.#client = { ...guard(this.#raw), abortRun: (campaignId, slotId) => this.#abortSlot(campaignId, slotId) };
    this.#sleep = hooks.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /**
   * Preflight: authenticates and says whether a claim could succeed. Claims nothing. Safe to repeat.
   * The answer gains `runnerOnly`, computed from the lab's own list of the key's permissions.
   */
  async connection(campaignId?: string, options: ConnectionOptions = {}): Promise<Connection> {
    if (campaignId !== undefined) assertUuid(campaignId, "campaignId");
    const attempts = 1 + Math.max(0, Math.floor(options.repeatsOnTransportFailure ?? 0));
    for (let attempt = 1; ; attempt += 1) {
      try {
        const response = await this.#fetch(`${this.#base}/api/connection${campaignId ? `?campaign=${campaignId}` : ""}`, { method: "GET", headers: { "x-acl-api-key": this.#key } });
        const text = await response.text();
        let body: unknown = null;
        try {
          body = text ? JSON.parse(text) : null;
        } catch {
          throw new AclTransportError("non_lab_answer", true);
        }
        if (!response.ok) {
          const code = body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string" ? (body as { error: string }).error : null;
          if (response.status >= 500 || code === null) throw new AclTransportError("non_lab_answer", true);
          throw new AclHttpError(response.status, code, body, "F3", "no");
        }
        if (body === null || typeof body !== "object" || Array.isArray(body)) throw new AclTransportError("non_lab_answer", true);
        this.log.push({ plane: "runner", op: "connection", status: response.status, outcome: "answered", repeat: attempt > 1 ? "transport_repeat" : undefined });
        const scopes = (body as { scopes?: unknown }).scopes;
        const runnerOnly = Array.isArray(scopes) && scopes.every((s) => typeof s === "string") ? scopes.length > 0 && scopes.every((s) => s === "campaigns:run") : null;
        if (options.requireRunnerOnly && runnerOnly !== true) {
          throw new AclConfigError("key_not_runner_only", runnerOnly === false ? "The lab says this key holds permissions beyond campaigns:run. A runner must not hold a control-plane key (I1)." : "The lab did not state the key's permissions, so it cannot be shown to be runner-only.");
        }
        return { ...(body as Connection), runnerOnly };
      } catch (error) {
        if (error instanceof AclTransportError && attempt < attempts) {
          this.log.push({ plane: "runner", op: "connection", outcome: "unknown", detail: error.reason });
          continue;
        }
        this.log.push({ plane: "runner", op: "connection", outcome: error instanceof AclTransportError ? "unknown" : "error", status: (error as { status?: number }).status, detail: (error as { code?: string }).code });
        throw error;
      }
    }
  }

  /**
   * Takes the next pending run. NOT idempotent: it is never repeated after a transport failure or after any answer other than
   * `429 run_quota_exceeded` (where the lab guarantees no run was created) and only when `quotaRetry` is given.
   * If the lab confirms the claim but the work item cannot be used, it throws AclClaimError (not an unknown outcome) after trying to abort the slot.
   */
  async claim(campaignId: string, options: ClaimOptions = {}): Promise<AclRun> {
    assertUuid(campaignId, "campaignId");
    const retry = options.quotaRetry;
    const attempts = retry ? 1 + Math.max(0, Math.floor(retry.attempts)) : 1;
    for (let attempt = 1; ; attempt += 1) {
      let work: unknown;
      try {
        work = await this.#raw.claim(campaignId);
      } catch (error) {
        let mapped: unknown = error;
        try {
          mapError(error);
        } catch (e) {
          mapped = e;
        }
        if (mapped instanceof AclHttpError && mapped.errorCode === "run_quota_exceeded" && attempt < attempts && retry) {
          this.#claimWaits += 1;
          this.log.push({ plane: "runner", op: "claim", status: mapped.status, outcome: "answered", detail: "run_quota_exceeded", repeat: "quota_wait" });
          await this.#sleep(Math.max(0, retry.delayMs));
          continue;
        }
        this.log.push({ plane: "runner", op: "claim", status: (mapped as { status?: number }).status, outcome: mapped instanceof AclTransportError ? "unknown" : "error", detail: (mapped as { code?: string }).code });
        throw mapped;
      }
      if (work === null || typeof work !== "object" || Array.isArray(work)) {
        // A success status whose body is not a JSON object is not the lab's answer: the claim may or may not have issued a slot (L-04).
        this.log.push({ plane: "runner", op: "claim", outcome: "unknown", detail: "non_lab_answer" });
        throw new AclTransportError("non_lab_answer", true);
      }
      const reason = unusableReason(work);
      if (reason === null) {
        try {
          const run = this.#attach(work as WorkItem);
          this.log.push({ plane: "runner", op: "claim", run: run.ordinal, status: 201, outcome: "answered" });
          return run;
        } catch (error) {
          this.log.push({ plane: "runner", op: "claim", status: 201, outcome: "answered", detail: "unusable_work_item" });
          throw await this.#unusable((error as { code?: string }).code ?? "invalid_actions_path", campaignId, work);
        }
      }
      this.log.push({ plane: "runner", op: "claim", status: 201, outcome: "answered", detail: "unusable_work_item" });
      throw await this.#unusable(reason, campaignId, work);
    }
  }

  /**
   * One abort request. The reference client returns only part of the answer, so the request is made here, through the same hardened
   * transport. A success is the lab's own shape (`{ run: { id: <this slot>, status } }` with a status other than "issued", which would
   * mean the run is still open): any other 2xx (a proxy page, an empty body, a different JSON) is not evidence that the run is closed and
   * is an unknown outcome. A run that was already closed answers 409 run_not_open instead (handled by the caller).
   */
  async #abortSlot(campaignId: string, slotId: string): Promise<{ alreadyClosed: boolean }> {
    const response = await this.#fetch(`${this.#base}/api/campaigns/${campaignId}/runs/${slotId}/abort`, { method: "POST", headers: { "x-acl-api-key": this.#key } });
    const text = await response.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    const object = body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
    if (!response.ok) {
      const code = object && typeof object.error === "string" ? object.error : null;
      if (response.status >= 500 || code === null) throw new AclTransportError("non_lab_answer", true);
      throw new AclHttpError(response.status, code, object, "F3", "no");
    }
    const run = object !== null && object.run !== null && typeof object.run === "object" && !Array.isArray(object.run) ? (object.run as Record<string, unknown>) : null;
    if (run === null || run.id !== slotId || typeof run.status !== "string" || run.status === "" || run.status === "issued") throw new AclTransportError("non_lab_answer", true);
    return { alreadyClosed: false };
  }

  /** The lab confirmed a claim the SDK cannot use: try to give the slot back, and say exactly what happened. */
  async #unusable(reason: string, campaignId: string, work: unknown): Promise<AclClaimError> {
    const slotId = (work as { slot?: { id?: unknown } } | null)?.slot?.id;
    let valid = false;
    try {
      assertUuid(slotId, "slotId");
      valid = true;
    } catch {
      valid = false;
    }
    if (!valid) return new AclClaimError(reason, { attempted: false, result: "not_possible", detail: "The work item carries no usable slot identifier." });
    let cleanup: ClaimCleanup;
    try {
      await this.#client.abortRun(campaignId, slotId as string);
      cleanup = { attempted: true, result: "closed" };
      this.log.push({ plane: "runner", op: "abort", status: 200, outcome: "answered", detail: "after_unusable_claim" });
    } catch (error) {
      if (error instanceof AclHttpError && error.status === 409 && error.errorCode === "run_not_open") {
        cleanup = { attempted: true, result: "already_closed", detail: "run_not_open" };
        this.log.push({ plane: "runner", op: "abort", status: 409, outcome: "answered", detail: "after_unusable_claim:run_not_open" });
      } else if (error instanceof AclHttpError) {
        cleanup = { attempted: true, result: "failed", detail: `HTTP ${error.status} ${error.errorCode ?? ""}`.trim() };
        this.log.push({ plane: "runner", op: "abort", status: error.status, outcome: "error", detail: "after_unusable_claim" });
      } else {
        cleanup = { attempted: true, result: "unknown", detail: error instanceof AclTransportError ? error.reason : "internal_error" };
        this.log.push({ plane: "runner", op: "abort", outcome: "unknown", detail: "after_unusable_claim" });
      }
    }
    return new AclClaimError(reason, cleanup);
  }

  #attach(work: WorkItem): AclRun {
    const run = new AclRun({ work, client: this.#client, log: this.log, base: this.#base, ordinal: this.#runs.length + 1 });
    this.#runs.push(run);
    return run;
  }

  /**
   * Re-attaches to a work item the caller already holds (for example one stored by an orchestrator). Nothing is sent. A work item that
   * cannot be used is refused with AclConfigError: this method never aborts a run on the caller's behalf.
   */
  adopt(work: WorkItem): AclRun {
    const reason = unusableReason(work);
    if (reason !== null) throw new AclConfigError(reason, "The work item cannot be used. Nothing was sent.");
    try {
      return this.#attach(work);
    } catch {
      throw new AclConfigError("invalid_actions_path", "The work item's actions path is not a path on the lab's own origin. Nothing was sent.");
    }
  }

  /**
   * Tries to abort every run this lab object claimed and has not seen end, one abort each, and reports each run on its own.
   * It never throws and never claims success it cannot show: a run is "closed" only if the lab said so, "open" if the lab refused,
   * "unknown" if no usable answer arrived (a 500 included). Runs that ended or were aborted already are counted as `skipped`.
   */
  async abortOpenRuns(options: SafeRepeat = {}): Promise<AbortReport> {
    const runs: RunClosure[] = [];
    let skipped = 0;
    for (const run of this.#runs) {
      if (run.state !== "open") {
        skipped += 1;
        continue;
      }
      const base = { ordinal: run.ordinal, runId: run.runId };
      try {
        const done = await run.abort(options);
        runs.push({ ...base, status: done.alreadyClosed ? "already_closed" : "closed" });
      } catch (error) {
        if (error instanceof AclHttpError) runs.push({ ...base, status: "open", httpStatus: error.status, errorCode: error.errorCode ?? undefined });
        else runs.push({ ...base, status: "unknown", reason: error instanceof AclTransportError ? error.reason : "internal_error" });
      }
    }
    const count = (status: RunClosure["status"]) => runs.filter((r) => r.status === status).length;
    const report: AbortReport = { runs, closed: count("closed"), alreadyClosed: count("already_closed"), stillOpen: count("open"), unknown: count("unknown"), skipped, allClosed: false };
    report.allClosed = report.stillOpen === 0 && report.unknown === 0;
    return report;
  }

  /** The local report (`acl-adapter-report/1`). A value for the customer's own files: this SDK has no method that sends it. */
  report(declared: DeclaredSettings, extra: ReportExtras = {}): AdapterReport {
    return buildReport({ log: this.log, claimWaits: this.#claimWaits, declared, ...extra });
  }

  toJSON(): { base: string } {
    return { base: this.#base };
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `AclLab { base: '${this.#base}' }`;
  }
}
