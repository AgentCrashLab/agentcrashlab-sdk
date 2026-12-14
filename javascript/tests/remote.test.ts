// The language-neutral kit (M-6): the SAME rules and the SAME stand-in lab drive adapters run as external processes over
// acl-adapter-protocol/1. The independent instrument is a ~250-line Python program written from the contract alone (kit/examples).
// These tests also check the harness's containment: no shell, a minimal environment, timeouts, and the process tree dying with the run.
import test from "node:test";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { launchExternalAdapter, ProtocolError, runConformance, RULE_IDS, type ExternalAdapter } from "../kit/index.ts";
import { DEFECTS } from "./defective.ts";

const node = process.execPath;
const strip = ["--experimental-strip-types", "--no-warnings"];
const serveJs = (...extra: string[]) => ({ command: node, args: [...strip, new URL("./fixtures/serve-js-adapter.ts", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"), ...extra] });
const python = new URL("../kit/examples/minimal_adapter.py", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const pythonCommand = (() => {
  for (const candidate of ["python", "python3", "py"]) if (spawnSync(candidate, ["--version"], { stdio: "ignore" }).status === 0) return candidate;
  return null;
})();
// Optional: a folder of agent-tools*.json files with the tool definitions of real scenarios. They belong to the private lab and are not part of
// this repository; without ACL_CATALOGUE_DIR the kit uses its two built-in tool sets and the tests that need the real catalogue are skipped.
const catalogue = (() => {
  const folder = process.env.ACL_CATALOGUE_DIR;
  if (!folder) return [] as Array<Array<Record<string, unknown>>>;
  const dir = pathToFileURL(resolve(folder) + "/");
  return readdirSync(dir).filter((f) => /^agent-tools(-.*)?.json$/.test(f)).map((f) => JSON.parse(readFileSync(new URL(f, dir), "utf8")).tools as Array<Record<string, unknown>>);
})();

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function gone(pid: number, ms = 3000) { const end = Date.now() + ms; while (Date.now() < end) { if (!alive(pid)) return true; await new Promise((r) => setTimeout(r, 50)); } return !alive(pid); }
const failed = (r: Awaited<ReturnType<typeof runConformance>>) => r.results.filter((x) => x.status === "fail").map((x) => x.id);

async function withAdapter<T>(spec: Parameters<typeof launchExternalAdapter>[0], body: (a: ExternalAdapter) => Promise<T>): Promise<{ value: T; pid: number | undefined }> {
  const adapter = await launchExternalAdapter(spec);
  try {
    return { value: await body(adapter), pid: adapter.pid };
  } finally {
    await adapter.dispose();
  }
}

test("a JavaScript adapter run as an external process passes C-01 to C-20 over the protocol, and its process is gone afterwards", async () => {
  const { value, pid } = await withAdapter(serveJs(), (a) => runConformance(a, { catalogue }));
  assert.deepEqual(value.results.map((r) => r.id), RULE_IDS);
  assert.deepEqual(failed(value), []);
  assert.equal(value.verdict, "pass");
  assert.ok(pid !== undefined && (await gone(pid)), "the adapter process was cleaned up");
});

for (const mode of ["sequential", "concurrent"] as const) {
  test(`the independent Python instrument passes C-01 to C-20 in ${mode} mode (written from the contract, standard library only)`, { skip: pythonCommand === null ? "Python is not installed here" : false }, async () => {
    const { value, pid } = await withAdapter({ command: pythonCommand!, args: [python, "--mode", mode] }, (a) => runConformance(a, { catalogue }));
    assert.deepEqual(failed(value), [], JSON.stringify(value.results.filter((r) => r.status === "fail")));
    assert.equal(value.verdict, "pass");
    assert.equal(value.adapter.name, "python-minimal-instrument");
    assert.match(value.results.find((r) => r.id === "C-14")!.detail, new RegExp(`declared ${mode}, observed ${mode}`));
    assert.ok(pid !== undefined && (await gone(pid)));
  });
}

// ---- the kit fails a Python adapter that breaks a rule, by the same rules ----
const PY_DEFECTS: Array<[string, string[], RegExp]> = [
  ["retry429", ["C-05"], /second request/],
  ["sleep429", ["C-05"], /waited/],
  ["leak-key", ["C-16"], /runner key|credential/],
  ["claim-repeat", ["C-10"], /repeated|records/],
];
for (const [defect, rules, reason] of PY_DEFECTS) {
  test(`the kit rejects a Python adapter with the defect '${defect}' (${rules.join(", ")})`, { skip: pythonCommand === null ? "Python is not installed here" : false }, async () => {
    const { value } = await withAdapter({ command: pythonCommand!, args: [python, "--defect", defect] }, (a) => runConformance(a, { only: rules }));
    assert.equal(value.verdict, "fail");
    assert.deepEqual(failed(value), rules);
    assert.match(value.results.filter((r) => r.status === "fail").map((r) => r.detail).join(" "), reason);
  });
}

// ---- the same defective JavaScript adapters are caught when they are external processes: detection does not depend on how the adapter runs ----
for (const name of ["retry-502", "task-guidance", "hidden-timer-200", "reorder-schema", "silent-claim-wait", "retry-429", "leaks-key"]) {
  test(`the kit rejects the external JavaScript adapter with the defect '${name}'`, async () => {
    const { value } = await withAdapter(serveJs("--defect", name), (a) => runConformance(a, { only: DEFECTS[name].rules, catalogue }));
    assert.equal(value.verdict, "fail", name);
    for (const rule of DEFECTS[name].rules) assert.equal(value.results.find((r) => r.id === rule)!.status, "fail", `${name} ${rule}`);
  });
}

// ---- containment ----
test("the adapter process does not inherit the caller's environment: a secret variable of the caller is not visible to it", { skip: pythonCommand === null }, async () => {
  process.env.ACL_TEST_SECRET = "must-not-travel";
  try {
    const { value } = await withAdapter({ command: pythonCommand!, args: [python] }, async (a) => a.name);
    assert.equal(value, "python-minimal-instrument");
    // ...unless the caller hands it over explicitly, which is a decision and not an accident.
    const passed = await withAdapter({ command: pythonCommand!, args: [python], env: { ACL_TEST_SECRET: "explicit" } }, async (a) => a.name);
    assert.match(passed.value, /LEAKED-ENV/);
  } finally {
    delete process.env.ACL_TEST_SECRET;
  }
});

test("an adapter that never announces itself is killed at the start-up timeout, tree and all", async () => {
  const fixture = new URL("./fixtures/misbehaving-adapters.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const t0 = Date.now();
  await assert.rejects(launchExternalAdapter({ command: node, args: [fixture, "hang"], startupTimeoutMs: 600 }), (e: unknown) => e instanceof ProtocolError && /no handshake line/.test(e.message));
  assert.ok(Date.now() - t0 < 5000);
});

test("an adapter whose answers are not the protocol is refused with a protocol violation, and is cleaned up", async () => {
  const fixture = new URL("./fixtures/misbehaving-adapters.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  await assert.rejects(launchExternalAdapter({ command: node, args: [fixture, "garbage"], messageTimeoutMs: 1000 }), (e: unknown) => e instanceof ProtocolError && /not JSON/.test(e.message));
});

test("the whole process tree dies with the run: a grandchild the adapter started does not survive", async () => {
  const fixture = new URL("./fixtures/misbehaving-adapters.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const adapter = await launchExternalAdapter({ command: node, args: [fixture, "orphan"], totalTimeoutMs: 60_000 });
  await new Promise((r) => setTimeout(r, 200));
  const grandchild = Number(/grandchild (\d+)/.exec(adapter.stderrTail())?.[1]);
  assert.ok(grandchild > 0 && alive(grandchild), "the grandchild exists");
  await adapter.dispose();
  assert.ok(await gone(adapter.pid!), "the adapter is gone");
  assert.ok(await gone(grandchild), "its child is gone too");
});

test("the total deadline stops a run that takes too long", async () => {
  const adapter = await launchExternalAdapter({ ...serveJs(), totalTimeoutMs: 700 });
  await new Promise((r) => setTimeout(r, 1200));
  await assert.rejects(adapter.open({ baseUrl: "http://127.0.0.1:9", apiKey: "x", campaignId: "x", claimQuotaRetry: { attempts: 0, delayMs: 1 } }), (e: unknown) => e instanceof ProtocolError);
  await adapter.dispose();
  assert.ok(await gone(adapter.pid!));
});

test("requests without the run's nonce are refused by the adapter's server (another local process cannot drive it)", async () => {
  const adapter = await launchExternalAdapter(serveJs());
  try {
    const { serveAdapter } = await import("../kit/serve.ts");
    const { createReferenceAdapter } = await import("../kit/index.ts");
    const served = await serveAdapter(createReferenceAdapter(), "n".repeat(32));
    try {
      for (const headers of [{}, { "x-acl-kit-nonce": "wrong" }]) {
        const r = await fetch(`http://127.0.0.1:${served.port}/v1/hello`, { method: "POST", headers, body: "{}" });
        assert.equal(r.status, 403);
      }
      const ok = await fetch(`http://127.0.0.1:${served.port}/v1/hello`, { method: "POST", headers: { "x-acl-kit-nonce": "n".repeat(32) }, body: "{}" });
      assert.equal(ok.status, 200);
    } finally {
      await served.close();
    }
    await assert.rejects(import("../kit/serve.ts").then((m) => m.serveAdapter(createReferenceAdapter(), "short")), /nonce/);
  } finally {
    await adapter.dispose();
  }
});
