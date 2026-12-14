// Runs an adapter written in ANY language as an external process and drives it over acl-adapter-protocol/1.
//
// What this is: a controlled, local test harness. The command to run is given by whoever invokes the kit on their own machine; the kit
// never accepts a command from the network and offers no service. What it does to protect the machine it runs on:
//   - no shell: the command and its arguments go to the operating system as given;
//   - a minimal environment: only a short allow-list of variables (path, temp, locale) plus the kit's own; the caller's other variables,
//     which may hold real credentials, are NOT passed on;
//   - loopback only: the kit connects to 127.0.0.1 on the port the adapter announced, with a per-run random nonce on every request;
//   - bounded: a start-up timeout, a timeout per message, a total deadline, a cap on message size and on the output it keeps;
//   - clean-up: the whole process tree is killed on close, on deadline, on error and when the kit's own process exits.
// What it does NOT do: limit the adapter's memory or CPU (no portable way exists), or sandbox its file or network access. Do not run an
// adapter you do not trust; the kit gives it only a stand-in lab's fake credentials, never a real key.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { AdapterReportView, AdapterResult, AdapterRun, AdapterUnderTest, OpenContext } from "./adapter.ts";
import { ADAPTER_PROTOCOL, HANDSHAKE_KEY, MAX_MESSAGE_BYTES, NONCE_ENV, NONCE_HEADER, PROTOCOL_ENV, ProtocolError, parseAdapterResult, parseHello, parseReport, parseStringList, type Operation } from "./protocol.ts";

export type ExternalAdapterSpec = {
  command: string;
  args?: string[];
  cwd?: string;
  /** Extra variables for the adapter. Credentials of the caller are never inherited. */
  env?: Record<string, string>;
  startupTimeoutMs?: number;
  /** Per protocol message. */
  messageTimeoutMs?: number;
  /** For the whole conformance run; the process is killed when it is reached. */
  totalTimeoutMs?: number;
};

export type ExternalAdapter = AdapterUnderTest & {
  /** Asks the adapter to stop and kills its process tree. Safe to call more than once. */
  dispose(): Promise<void>;
  /** The last bytes the adapter wrote to stderr (capped), for diagnosis only. */
  stderrTail(): string;
  readonly pid: number | undefined;
};

// Locations and platform facts that interpreters and launchers need to find themselves (for example the Python install manager needs
// LOCALAPPDATA). None of them is a credential. Everything else of the caller's environment is withheld.
const ENV_ALLOW = new Set([
  "PATH", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA",
  "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "OS", "LANG", "LC_ALL", "PYTHONUTF8", "PYTHONIOENCODING",
]);
const TAIL_BYTES = 16_384;

function cleanEnvironment(extra: Record<string, string>, nonce: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined && ENV_ALLOW.has(name.toUpperCase())) env[name] = value;
  return { ...env, ...extra, [NONCE_ENV]: nonce, [PROTOCOL_ENV]: ADAPTER_PROTOCOL };
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    else process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

export async function launchExternalAdapter(spec: ExternalAdapterSpec): Promise<ExternalAdapter> {
  const nonce = randomBytes(24).toString("hex");
  const startupTimeoutMs = spec.startupTimeoutMs ?? 15_000;
  const messageTimeoutMs = spec.messageTimeoutMs ?? 15_000;
  const totalTimeoutMs = spec.totalTimeoutMs ?? 180_000;
  const child = spawn(spec.command, spec.args ?? [], { cwd: spec.cwd, env: cleanEnvironment(spec.env ?? {}, nonce), shell: false, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  let stdoutBuffer = "";
  let exited: string | null = null;
  const onExit = () => killTree(child);
  process.once("exit", onExit);
  child.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-TAIL_BYTES); });
  child.on("exit", (code, signal) => { exited = `adapter process exited (${code ?? signal})`; });
  child.on("error", (error) => { exited = `adapter process could not start (${(error as NodeJS.ErrnoException).code ?? "error"})`; });
  const deadline = setTimeout(() => { exited = "the total deadline for the adapter process was reached"; killTree(child); }, totalTimeoutMs);

  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(deadline);
    process.off("exit", onExit);
    killTree(child);
    await new Promise<void>((resolve) => { if (child.exitCode !== null || child.pid === undefined) resolve(); else { child.once("exit", () => resolve()); setTimeout(resolve, 2000); } });
  };

  // handshake: one line on stdout
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ProtocolError(`no handshake line within ${startupTimeoutMs} ms`)), startupTimeoutMs);
    const fail = (message: string) => { clearTimeout(timer); reject(new ProtocolError(message)); };
    child.stdout!.on("data", (chunk: Buffer) => {
      stdoutBuffer = (stdoutBuffer + chunk.toString("utf8")).slice(-TAIL_BYTES);
      const newline = stdoutBuffer.indexOf("\n");
      if (newline === -1 || timer === undefined) return;
      const line = stdoutBuffer.slice(0, newline);
      stdoutBuffer = "";
      child.stdout!.removeAllListeners("data");
      child.stdout!.on("data", () => undefined); // keep draining; the content is not used
      try {
        const parsed = JSON.parse(line)?.[HANDSHAKE_KEY];
        if (!parsed || parsed.protocol !== ADAPTER_PROTOCOL || !Number.isInteger(parsed.port) || parsed.port < 1024 || parsed.port > 65_535) return fail(`the first stdout line is not a valid ${ADAPTER_PROTOCOL} handshake`);
        clearTimeout(timer);
        resolve(parsed.port as number);
      } catch {
        fail(`the first stdout line is not JSON (${JSON.stringify(line.slice(0, 80))})`);
      }
    });
    child.once("exit", () => fail(`${exited ?? "adapter process exited"} before the handshake${stderr ? `; stderr: ${stderr.slice(-200).replace(/\s+/g, " ")}` : ""}`));
    child.once("error", () => fail(exited ?? "adapter process could not start"));
  }).catch(async (error) => { await dispose(); throw error; });

  const send = async (op: Operation, body: unknown = {}): Promise<unknown> => {
    if (exited) throw new ProtocolError(exited);
    let response: Response;
    try {
      response = await fetch(`http://127.0.0.1:${port}/v1/${op}`, { method: "POST", redirect: "error", headers: { "content-type": "application/json", [NONCE_HEADER]: nonce }, body: JSON.stringify(body), signal: AbortSignal.timeout(messageTimeoutMs) });
    } catch (error) {
      throw new ProtocolError(exited ?? ((error as Error).name === "TimeoutError" ? `no answer to '${op}' within ${messageTimeoutMs} ms` : `the adapter did not answer '${op}'`));
    }
    const text = await response.text();
    if (text.length > MAX_MESSAGE_BYTES) throw new ProtocolError(`the answer to '${op}' is larger than ${MAX_MESSAGE_BYTES} bytes`);
    let envelope: { ok?: unknown; result?: unknown; error?: { message?: unknown } };
    try {
      envelope = JSON.parse(text);
    } catch {
      throw new ProtocolError(`the answer to '${op}' is not JSON`);
    }
    if (envelope.ok === false) throw new Error(typeof envelope.error?.message === "string" ? envelope.error.message : "the adapter reported an error");
    if (envelope.ok !== true) throw new ProtocolError(`the answer to '${op}' has no ok field`);
    return envelope.result;
  };

  const hello = parseHello(await send("hello").catch(async (error) => { await dispose(); throw error; }));
  let overhead: number | undefined;

  return {
    name: hello.name,
    version: hello.version,
    recipe: hello.recipe,
    pid: child.pid,
    stderrTail: () => stderr,
    dispose,
    async channelOverheadMs() {
      if (overhead !== undefined) return overhead;
      const times: number[] = [];
      for (let i = 0; i < 15; i += 1) {
        const t0 = performance.now();
        await send("ping");
        times.push(performance.now() - t0);
      }
      times.splice(0, 3);
      times.sort((a, b) => a - b);
      overhead = times[Math.floor(times.length / 2)];
      return overhead;
    },
    async open(context: OpenContext): Promise<AdapterRun> {
      const opened = (await send("open", context)) as { session?: unknown };
      if (typeof opened?.session !== "string") throw new ProtocolError("open must answer with a session id");
      const session = opened.session;
      const run: AdapterRun = {
        agentInput: async () => ((await send("agent_input", { session })) as { value: unknown }).value,
        frameworkTools: async () => {
          const value = ((await send("framework_tools", { session })) as { value: unknown }).value;
          if (!Array.isArray(value)) throw new ProtocolError("framework_tools must answer with an array");
          return value;
        },
        call: async (tool, args) => parseAdapterResult(await send("call", { session, tool, args })) as AdapterResult,
        callBatch: async (calls) => {
          const results = ((await send("call_batch", { session, calls })) as { results?: unknown }).results;
          if (!Array.isArray(results)) throw new ProtocolError("call_batch must answer with a results array");
          return results.map((r) => parseAdapterResult(r));
        },
        fail: async (error) => { await send("fail", { session, message: error.message }); },
        captured: async () => parseStringList(((await send("captured", { session })) as { lines?: unknown }).lines, "captured.lines"),
        report: async () => parseReport(await send("report", { session })) as AdapterReportView,
        close: async () => { await send("close", { session }).catch(() => undefined); },
      };
      return run;
    },
  };
}
