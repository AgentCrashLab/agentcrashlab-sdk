// H-1: the package must work once installed, outside this repository. This runs the real verification (npm pack, install in a clean
// temp directory, import and run, the CLI, and a strict TypeScript consumer) and checks that each step passed.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { acquireBuildLock } from "../scripts/lock.mjs";

const root = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

test("the packed package installs in a clean directory outside the repository, imports, runs, and type-checks for a consumer", { timeout: 240_000 }, () => {
  const run = spawnSync(process.execPath, [new URL("../scripts/verify-package.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")], { encoding: "utf8", cwd: new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1") });
  assert.equal(run.status, 0, run.stdout.slice(-2000) + run.stderr.slice(-1000));
  const result = JSON.parse(run.stdout.slice(run.stdout.indexOf("{"))) as { ok: boolean; steps: Array<{ name: string; ok: boolean }> };
  assert.equal(result.ok, true);
  assert.ok(result.steps.length >= 10);
  for (const step of result.steps) assert.equal(step.ok, true, step.name);
});

test("the reference client inside the build is byte-identical to the vendored copy, and the build imports nothing outside itself", async () => {
  const release = await acquireBuildLock(root); // another test run may be rebuilding dist/ right now
  try {
  const manifest = JSON.parse(readFileSync(new URL("../dist/BUILD-MANIFEST.json", import.meta.url), "utf8")) as { referenceClient: { sha256: string }; files: string[] };
  const source = createHash("sha256").update(readFileSync(new URL("../vendor/acl-client.mjs", import.meta.url))).digest("hex");
  const copy = createHash("sha256").update(readFileSync(new URL("../dist/src/acl-client.mjs", import.meta.url))).digest("hex");
  assert.equal(copy, source);
  assert.equal(manifest.referenceClient.sha256, source);
  assert.ok(manifest.files.includes("src/index.js") && manifest.files.includes("src/index.d.ts") && manifest.files.includes("kit/examples/minimal_adapter.py"));
  for (const file of manifest.files.filter((f) => f.endsWith(".js") || f.endsWith(".d.ts"))) {
    const text = readFileSync(new URL(`../dist/${file}`, import.meta.url), "utf8");
    assert.ok(!/["']\.\.\/\.\.\/\.\.\//.test(text), `${file} reaches outside the package`);
    assert.ok(!/from\s+["'][^"']+\.ts["']/.test(text), `${file} imports a .ts file`);
  }
  } finally {
    release();
  }
});

test("package.json: no runtime dependency, only the two authorised development tools with exact versions, a lockfile, an honest private draft", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8")) as { packages: Record<string, { version?: string; dev?: boolean; license?: string; resolved?: string; integrity?: string; hasInstallScript?: boolean }> };
  assert.deepEqual(pkg.dependencies, {});
  assert.deepEqual(pkg.devDependencies, { "@types/node": "24.19.2", typescript: "5.9.3" });
  assert.equal(pkg.private, true);
  assert.equal(pkg.license, "Apache-2.0");
  assert.equal(pkg.main, "./dist/src/index.js");
  assert.equal(pkg.types, "./dist/src/index.d.ts");
  const names = Object.keys(lock.packages).filter((k) => k !== "");
  assert.deepEqual(names.sort(), ["node_modules/@types/node", "node_modules/typescript", "node_modules/undici-types"]);
  for (const name of names) {
    const entry = lock.packages[name];
    assert.equal(entry.dev, true, `${name} is a development dependency only`);
    assert.ok(entry.integrity?.startsWith("sha512-") && entry.resolved?.startsWith("https://registry.npmjs.org/"), `${name} is pinned by integrity to the npm registry`);
    assert.notEqual(entry.hasInstallScript, true, `${name} has no install script`);
  }
  assert.equal(lock.packages["node_modules/typescript"].version, "5.9.3");
  assert.equal(lock.packages["node_modules/@types/node"].version, "24.19.2");
});
