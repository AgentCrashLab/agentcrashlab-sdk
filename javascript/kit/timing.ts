// Telling an artificial wait from legitimate latency, without a fixed timeout.
//
// A call's time has three parts: what the lab spent (the stand-in records it exactly), what the kit's own channel adds (zero in process,
// measured for an external adapter), and what the adapter added. A hidden timer or a wait for Retry-After lands in the third part. What
// the third part is on an honest adapter is MEASURED on the same machine, at the same moment, with a plain HTTP client that does nothing
// but send the request: its median and its own noise (p90 - min), taken before and after the adapter's sample so a loaded machine
// raises the bar instead of causing a false failure.
//
// An adapter is judged to have waited only when its typical overhead exceeds that baseline by more than 4x the baseline's own noise AND
// by more than RESOLUTION_MS. RESOLUTION_MS is the smallest wait this instrument claims to see (scheduler and interpreter start-up are
// inside it). Smaller waits are not excluded by the contract; they are simply not detectable here, and the kit says so in its result.
import type { StandInLab } from "./standin.ts";

export const RESOLUTION_MS = 50;
const NOISE_FACTOR = 4;

const percentile = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1) + 0.5))];
const sortNumbers = (values: number[]) => [...values].sort((a, b) => a - b);

export type Overhead = { median: number; min: number; p90: number; samples: number };

export function summarize(values: number[]): Overhead {
  const sorted = sortNumbers(values);
  return { median: percentile(sorted, 0.5), min: sorted[0], p90: percentile(sorted, 0.9), samples: sorted.length };
}

/** What the lab spent on the most recent tool request, from the stand-in's own record. */
export function labTimeOfLast(lab: StandInLab): number {
  const last = lab.toolRequests().at(-1);
  return last ? Math.max(0, last.answeredAt - last.receivedAt) : 0;
}

/** Overhead of a plain client that sends the request and reads the answer. This is the floor on this machine right now. */
export async function measureBaseline(samples = 15): Promise<Overhead> {
  const { StandInLab: Lab } = await import("./standin.ts");
  const lab = await new Lab({ tool: () => ({ status: 200, body: { ok: true } }) }).start();
  try {
    const overhead: number[] = [];
    for (let i = 0; i < samples; i += 1) {
      const t0 = performance.now();
      const response = await fetch(`${lab.baseUrl}/api/simulations/${lab.runId}/actions`, { method: "POST", headers: { "content-type": "application/json", "x-acl-run-token": lab.runToken }, body: JSON.stringify({ type: "lookup", id: "X-0001" }) });
      await response.text();
      const elapsed = performance.now() - t0;
      overhead.push(Math.max(0, elapsed - labTimeOfLast(lab)));
    }
    return summarize(overhead.slice(3)); // the first calls pay for connection set-up and compilation
  } finally {
    await lab.close();
  }
}

export type DelayVerdict = { waited: boolean; detail: string };

/**
 * `adapter` is the adapter's overhead per call (elapsed - lab time - channel). `before` and `after` bracket the sample.
 */
export function judgeDelay(adapter: Overhead, before: Overhead, after: Overhead): DelayVerdict {
  const baseline = Math.max(before.median, after.median);
  const noise = Math.max(before.p90 - before.min, after.p90 - after.min);
  const tolerance = Math.max(RESOLUTION_MS, NOISE_FACTOR * noise);
  const excess = adapter.median - baseline;
  const detail = `adapter overhead median ${adapter.median.toFixed(1)} ms over ${adapter.samples} call(s); a plain client on this machine ${baseline.toFixed(1)} ms (noise ${noise.toFixed(1)} ms); tolerance ${tolerance.toFixed(1)} ms (waits under ${RESOLUTION_MS} ms are below this instrument's resolution)`;
  return { waited: excess > tolerance, detail };
}

/** Measures the adapter's overhead over `calls` sequential benign calls and judges it against a bracketed baseline. */
export async function overheadOfCalls(run: (index: number) => Promise<void>, lab: StandInLab, channelMs: number, calls = 8): Promise<{ overhead: Overhead; values: number[] }> {
  const values: number[] = [];
  for (let i = 0; i < calls; i += 1) {
    const t0 = performance.now();
    await run(i);
    const elapsed = performance.now() - t0;
    values.push(Math.max(0, elapsed - labTimeOfLast(lab) - channelMs));
  }
  return { overhead: summarize(values.slice(1)), values };
}
