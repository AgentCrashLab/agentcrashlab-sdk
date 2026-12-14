import type { ParallelMode } from "./types.ts";

/**
 * The SDK's own record of what it did, for the local report only. It holds no credential, no run id, no URL, no argument
 * and no response body: route templates, tool names, statuses and counters. It is never sent anywhere (obligation I20).
 */
export type LogEntry = {
  seq: number;
  plane: "runner" | "agent";
  op: "connection" | "claim" | "reissue" | "abort" | "tool";
  /** Position of the run in this lab object (1, 2, ...). Never the run id. */
  run?: number;
  tool?: string;
  /** HTTP status of a complete answer; absent when there was none. */
  status?: number;
  outcome: "answered" | "unknown" | "refused_locally" | "error";
  detail?: string;
  /** For repeats the SDK itself performed under a declared option. */
  repeat?: "quota_wait" | "transport_repeat";
};

/** Concurrency is measured per run: two runs that merely overlap in time are not a concurrent run. */
export type RunStats = { ordinal: number; inFlight: number; peakInFlight: number; modes: ParallelMode[]; toolCalls: number };

export class EventLog {
  readonly entries: LogEntry[] = [];
  readonly runs: RunStats[] = [];
  push(entry: Omit<LogEntry, "seq">): void {
    this.entries.push({ seq: this.entries.length + 1, ...entry });
  }
  stats(ordinal: number): RunStats {
    let found = this.runs.find((r) => r.ordinal === ordinal);
    if (!found) {
      found = { ordinal, inFlight: 0, peakInFlight: 0, modes: [], toolCalls: 0 };
      this.runs.push(found);
    }
    return found;
  }
  begin(ordinal: number): void {
    const s = this.stats(ordinal);
    s.inFlight += 1;
    s.toolCalls += 1;
    if (s.inFlight > s.peakInFlight) s.peakInFlight = s.inFlight;
  }
  end(ordinal: number): void {
    this.stats(ordinal).inFlight -= 1;
  }
  mode(ordinal: number, mode: ParallelMode): void {
    this.stats(ordinal).modes.push(mode);
  }
}
