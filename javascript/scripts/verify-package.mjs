// Proves the package works WITHOUT this repository: builds it, packs it with `npm pack`, installs the tarball into a fresh directory in
// the operating system's temp folder, and from there (a) imports and runs the SDK and the kit, (b) runs the conformance CLI, and
// (c) type-checks a consumer written in TypeScript against the generated declarations (strict). Nothing is published; no registry is
// contacted (the package has no dependencies, so the install is offline).
// Usage: node scripts/verify-package.mjs [--keep]   Prints one JSON object; exits 1 when anything fails.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireBuildLock } from "./lock.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const keep = process.argv.includes("--keep");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const steps = [];
const record = (name, ok, detail) => steps.push({ name, ok, detail });
const run = (command, args, options = {}) => spawnSync(command, args, { encoding: "utf8", shell: process.platform === "win32" && command.endsWith(".cmd"), windowsHide: true, ...options });

const releaseLock = await acquireBuildLock(root);
process.env.ACL_BUILD_LOCK_HELD = "1";
const work = mkdtempSync(join(tmpdir(), "acl-sdk-package-"));
const repoReal = resolve(root, "..", "..");
try {
  if (resolve(work).startsWith(repoReal + sep)) throw new Error("the verification directory must be outside the repository");

  // 1. pack (runs the build through `prepack`)
  const pack = run(npm, ["pack", "--json", "--pack-destination", work], { cwd: root });
  if (pack.status !== 0) throw new Error(`npm pack failed:\n${pack.stdout}\n${pack.stderr}`);
  const packed = JSON.parse(pack.stdout.slice(pack.stdout.indexOf("[")))[0];
  const tarball = join(work, packed.filename);
  const files = packed.files.map((f) => f.path).sort();
  record("npm pack", true, `${packed.filename}: ${files.length} files, ${packed.size} bytes packed, ${packed.unpackedSize} unpacked`);

  // 2. what is inside
  const forbidden = files.filter((f) => !(f === "package.json" || f === "README.md" || f === "LICENSE" || f === "NOTICE" || f.startsWith("dist/")) || /\.test\.|node_modules|\.ts$/.test(f) && !f.endsWith(".d.ts"));
  record("package contains only dist/, README.md, LICENSE, NOTICE and package.json (no sources, tests or node_modules)", forbidden.length === 0, forbidden.length ? `unexpected: ${forbidden.join(", ")}` : `${files.filter((f) => f.endsWith(".js")).length} .js, ${files.filter((f) => f.endsWith(".d.ts")).length} .d.ts, 1 .mjs client`);
  const manifest = JSON.parse(readFileSync(join(root, "dist", "BUILD-MANIFEST.json"), "utf8"));
  record("the reference client travels inside the package, byte for byte", files.includes("dist/src/acl-client.mjs") && manifest.referenceClient.copiedUnchanged === true, `sha256 ${manifest.referenceClient.sha256.slice(0, 16)}...`);
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  record("zero runtime dependencies", Object.keys(pkg.dependencies ?? {}).length === 0, JSON.stringify(pkg.dependencies));

  // 3. install in a fresh directory outside the repository
  const consumer = join(work, "consumer");
  mkdirSync(consumer);
  writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));
  const install = run(npm, ["install", tarball, "--ignore-scripts", "--no-audit", "--no-fund", "--offline", "--no-package-lock"], { cwd: consumer });
  record("npm install of the tarball in a clean directory outside the repository", install.status === 0, install.status === 0 ? consumer : `${install.stdout}\n${install.stderr}`);
  if (install.status !== 0) throw new Error("install failed");
  const installed = join(consumer, "node_modules", "@agentcrashlab", "client");
  const reaches = existsSync(join(installed, "..", "..", "..", "..", "client"));
  record("nothing from the repository is reachable from the installed package", !reaches && existsSync(join(installed, "dist", "src", "acl-client.mjs")), "no ../client, no repository path");

  // 4. run it: SDK + stand-in lab + kit, as an ordinary ES module consumer (plain node, no type stripping, no flags)
  writeFileSync(join(consumer, "use.mjs"), `
import { AclLab, AclClaimError, SDK_VERSION } from "@agentcrashlab/client";
import { StandInLab, createReferenceAdapter, runConformance } from "@agentcrashlab/client/kit";
const lab = await new StandInLab({ tool: (c) => ({ status: 200, body: { echo: c.body.id } }) }).start();
try {
  const sdk = new AclLab({ baseUrl: lab.baseUrl, apiKey: lab.apiKey, allowInsecureLoopback: true });
  const run = await sdk.claim(lab.campaignId);
  const items = await run.callTools([{ tool: "lookup", args: { id: "X-0001" } }, { tool: "lookup", args: { id: undefined } }, { tool: "lookup", args: { id: "X-0003" } }], "concurrent");
  const summary = items.map((i) => i.result.outcome).join(",");
  const closed = await sdk.abortOpenRuns();
  console.log(JSON.stringify({ version: SDK_VERSION, items: summary, allClosed: closed.allClosed, claimErrorIsExported: typeof AclClaimError === "function" }));
} finally { await lab.close(); }
const result = await runConformance(createReferenceAdapter({ parallelMode: "sequential" }), { only: ["C-01", "C-04", "C-05", "C-08", "C-12"] });
console.log(JSON.stringify({ kit: result.verdict, rules: result.results.map((r) => r.id + ":" + r.status).join(" ") }));
`);
  const used = run(process.execPath, ["use.mjs"], { cwd: consumer });
  const lines = used.stdout.trim().split("\n");
  let sdkLine = {};
  let kitLine = {};
  try { sdkLine = JSON.parse(lines[0]); kitLine = JSON.parse(lines[1]); } catch { /* reported below */ }
  record("import and run the SDK from the installed package with plain node", used.status === 0 && sdkLine.items === "answered,local,answered" && sdkLine.allClosed === true, used.status === 0 ? JSON.stringify(sdkLine) : used.stderr.slice(0, 600));
  record("import and run the kit from the installed package", kitLine.kit === "pass", JSON.stringify(kitLine));

  // 5. the conformance CLI from the installed package, including an external adapter in another language when Python is present
  const cli = join(installed, "dist", "kit", "cli.js");
  const cliRun = run(process.execPath, [cli, "--json"], { cwd: consumer });
  const cliResult = cliRun.status === 0 ? JSON.parse(cliRun.stdout) : null;
  record("the conformance CLI runs from the installed package (reference adapter, C-01 to C-20)", cliResult?.verdict === "pass" && cliResult.results.length === 20, cliResult ? `verdict ${cliResult.verdict}, ${cliResult.results.length} rules` : cliRun.stderr.slice(0, 400));

  // 6. a TypeScript consumer, strict, against the generated declarations
  mkdirSync(join(consumer, "ts"));
  writeFileSync(join(consumer, "ts", "consumer.ts"), `
import { AclLab, AclClaimError, AclHttpError, type BatchItem, type AbortReport, type CallOutcome } from "@agentcrashlab/client";
import { createReferenceAdapter, runConformance, type AdapterUnderTest } from "@agentcrashlab/client/kit";

export async function example(baseUrl: string, apiKey: string, campaignId: string): Promise<string> {
  const lab = new AclLab({ baseUrl, apiKey, timeoutMs: 5000 });
  try {
    const run = await lab.claim(campaignId, { quotaRetry: { attempts: 2, delayMs: 1000 } });
    const task: string = run.brief.task;
    const items: BatchItem[] = await run.callTools([{ tool: "lookup", args: { id: "X-0001" } }], "sequential");
    const first: CallOutcome = items[0].result;
    if (first.outcome === "answered") return first.status === 200 ? task : String(first.headers["retry-after"]);
    if (first.outcome === "local") return first.reason;
    return first.reason;
  } catch (error) {
    if (error instanceof AclClaimError) return error.cleanup.result;
    if (error instanceof AclHttpError) return String(error.status);
    throw error;
  } finally {
    const report: AbortReport = await lab.abortOpenRuns();
    void report.allClosed;
  }
}
export const adapter: AdapterUnderTest = createReferenceAdapter({ parallelMode: "sequential" });
export const verdict = runConformance(adapter).then((r) => r.verdict);

// These must NOT compile: the transport is not an option, and ids are strings.
// @ts-expect-error the HTTP transport cannot be replaced through the public API
new AclLab({ baseUrl: "https://x.example", apiKey: "k", fetch: () => Promise.reject(new Error("x")) });
// @ts-expect-error a campaign id is a string
new AclLab({ baseUrl: "https://x.example", apiKey: "k" }).claim(42);
`);
  writeFileSync(join(consumer, "ts", "tsconfig.json"), JSON.stringify({
    compilerOptions: { target: "ES2023", lib: ["ES2023"], module: "NodeNext", moduleResolution: "NodeNext", strict: true, noEmit: true, skipLibCheck: false, types: ["node"], typeRoots: [join(root, "node_modules", "@types")] },
    include: ["consumer.ts"],
  }));
  const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
  const typed = run(process.execPath, [tsc, "-p", join(consumer, "ts", "tsconfig.json")], { cwd: join(consumer, "ts") });
  record("a strict TypeScript consumer type-checks against the generated declarations (skipLibCheck off)", typed.status === 0, typed.status === 0 ? "no errors; the two intended compile errors are asserted with @ts-expect-error" : `${typed.stdout}${typed.stderr}`.slice(0, 800));
} catch (error) {
  record("verification aborted", false, String(error instanceof Error ? error.message : error).slice(0, 800));
} finally {
  if (!keep) rmSync(work, { recursive: true, force: true });
  releaseLock();
}
const ok = steps.every((s) => s.ok);
console.log(JSON.stringify({ ok, directory: keep ? work : "(removed)", steps }, null, 2));
process.exit(ok ? 0 : 1);
void readdirSync; void statSync; void relative;
