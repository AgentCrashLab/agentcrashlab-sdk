import { AclConfigError } from "./errors.ts";
import type { EventLog } from "./log.ts";
import { CONTRACT_ID, REPORT_SCHEMA, SDK_NAME, SDK_VERSION } from "./version.ts";

/** Declared settings: what the customer says about the configuration. Flat, non-sensitive, as the lab itself stores them. */
export type DeclaredSettings = Record<string, string>;

export type AdapterReport = {
  schema: typeof REPORT_SCHEMA;
  contract: typeof CONTRACT_ID;
  /** Never sent to the lab. This object has no route to it. */
  localOnly: true;
  sdk: { name: string; version: string };
  framework?: { name: string; version?: string };
  adapter?: { name: string; version?: string };
  /** DECLARED by the customer. Not observed, not verified. */
  declared: DeclaredSettings;
  /** OBSERVED by this SDK on its own requests (what it did on the wire). Not an observation of the lab or of the model. */
  observed: {
    calls: Record<string, { count: number; statuses: Record<string, number>; unknown: number }>;
    counters: { toolCalls: number; unknownOutcomes: number; claimWaits: number; transportRepeats: number; refusedLocally: number; infraRepeats: number };
    /**
     * Measured PER RUN: the peak number of calls of one run in flight at once. `peakInFlight` is the largest per-run peak, so two
     * sequential runs that merely overlap in time are still "sequential". The unit of concurrency is the run, never the lab object.
     */
    parallelism: {
      peakInFlight: number;
      observed: "sequential" | "concurrent" | "none";
      declaredModes: Array<"sequential" | "concurrent">;
      perRun: Array<{ run: number; toolCalls: number; peakInFlight: number; observed: "sequential" | "concurrent" | "none"; declaredModes: Array<"sequential" | "concurrent"> }>;
    };
  };
  /** DECLARED counters about events that never reached the lab (framework or agent side). Only what the adapter chose to count. */
  declaredCounters: Record<string, number>;
};

export type NameVersion = { name: string; version?: string };
export type ReportExtras = { declaredCounters?: Record<string, number>; framework?: NameVersion; adapter?: NameVersion };

const KEY = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/;
const CREDENTIAL = /\b(?:acl|run)_[A-Za-z0-9_-]{20,}/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** Same limits the lab applies to declared configuration, plus a credential scan. Throws on anything that does not fit. */
export function validateDeclared(settings: unknown): DeclaredSettings {
  if (settings === null || typeof settings !== "object" || Array.isArray(settings)) throw new AclConfigError("invalid_declared", "declared settings must be a flat object.");
  const entries = Object.entries(settings as Record<string, unknown>);
  if (entries.length > 20) throw new AclConfigError("invalid_declared", "At most 20 declared settings.");
  const out: DeclaredSettings = {};
  for (const [key, value] of entries) {
    if (!KEY.test(key)) throw new AclConfigError("invalid_declared", "A declared key is not valid.");
    if (typeof value !== "string" || value.length > 200 || CONTROL.test(value)) throw new AclConfigError("invalid_declared", `Declared value for '${key}' must be a string of at most 200 characters without control characters.`);
    if (CREDENTIAL.test(value)) throw new AclConfigError("invalid_declared", `Declared value for '${key}' looks like a credential and was refused.`);
    out[key] = value;
  }
  return out;
}

/** The same limits as a declared value: a short string, no control characters, nothing shaped like a credential. */
function validateNameVersion(what: string, value: NameVersion | undefined): NameVersion | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object") throw new AclConfigError("invalid_declared", `${what} must be { name, version? }.`);
  const out: NameVersion = { name: checkText(`${what}.name`, value.name) };
  if (value.version !== undefined) out.version = checkText(`${what}.version`, value.version);
  return out;
}

function checkText(label: string, value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 200 || CONTROL.test(value)) throw new AclConfigError("invalid_declared", `${label} must be a non-empty string of at most 200 characters without control characters.`);
  if (CREDENTIAL.test(value)) throw new AclConfigError("invalid_declared", `${label} looks like a credential and was refused.`);
  return value;
}

export function buildReport(input: {
  log: EventLog;
  claimWaits: number;
  declared: DeclaredSettings;
  declaredCounters?: Record<string, number>;
  framework?: NameVersion;
  adapter?: NameVersion;
}): AdapterReport {
  const framework = validateNameVersion("framework", input.framework);
  const adapter = validateNameVersion("adapter", input.adapter);
  const calls: AdapterReport["observed"]["calls"] = {};
  let toolCalls = 0;
  let unknownOutcomes = 0;
  let transportRepeats = 0;
  let refused = 0;
  for (const entry of input.log.entries) {
    if (entry.repeat === "transport_repeat") transportRepeats += 1;
    if (entry.op !== "tool" || entry.tool === undefined) continue;
    toolCalls += 1;
    const bucket = (calls[entry.tool] ??= { count: 0, statuses: {}, unknown: 0 });
    bucket.count += 1;
    if (entry.status !== undefined) bucket.statuses[String(entry.status)] = (bucket.statuses[String(entry.status)] ?? 0) + 1;
    if (entry.outcome === "unknown") {
      bucket.unknown += 1;
      unknownOutcomes += 1;
    }
    if (entry.outcome === "refused_locally") refused += 1;
  }
  const label = (peak: number): "sequential" | "concurrent" | "none" => (peak === 0 ? "none" : peak > 1 ? "concurrent" : "sequential");
  const perRun = input.log.runs.map((r) => ({ run: r.ordinal, toolCalls: r.toolCalls, peakInFlight: r.peakInFlight, observed: label(r.peakInFlight), declaredModes: [...r.modes] }));
  const counters = input.declaredCounters ?? {};
  for (const [name, value] of Object.entries(counters)) {
    if (!KEY.test(name) || !Number.isInteger(value) || value < 0) throw new AclConfigError("invalid_declared", "A declared counter must have a valid name and a non-negative integer value.");
  }
  return {
    schema: REPORT_SCHEMA,
    contract: CONTRACT_ID,
    localOnly: true,
    sdk: { name: SDK_NAME, version: SDK_VERSION },
    ...(framework ? { framework } : {}),
    ...(adapter ? { adapter } : {}),
    declared: validateDeclared(input.declared),
    observed: {
      calls,
      counters: { toolCalls, unknownOutcomes, claimWaits: input.claimWaits, transportRepeats, refusedLocally: refused, infraRepeats: 0 },
      parallelism: {
        peakInFlight: Math.max(0, ...perRun.map((r) => r.peakInFlight)),
        observed: label(Math.max(0, ...perRun.map((r) => r.peakInFlight))),
        declaredModes: perRun.flatMap((r) => r.declaredModes),
        perRun,
      },
    },
    declaredCounters: { ...counters },
  };
}
