// Builds the distributable package into dist/ and nothing else:
//   1. compiles src/ and kit/ to JavaScript with declarations (TypeScript, a development dependency);
//   2. copies the minimal HTTP client (vendor/acl-client.mjs) BYTE FOR BYTE next to the compiled output, so the package
//      does not reach outside itself, and rewrites the one import that pointed at it. The client is not duplicated in source control;
//   3. writes a manifest with the hashes, and
//   4. refuses to finish if any compiled file imports something outside the package or any non-relative, non-node: module.
// No network, no install, no publish.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireBuildLock } from "./lock.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const clientSource = resolve(root, "vendor/acl-client.mjs");
const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");
const release = process.env.ACL_BUILD_LOCK_HELD ? () => undefined : await acquireBuildLock(root);
try {

rmSync(dist, { recursive: true, force: true });
const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
if (!existsSync(tsc)) throw new Error("typescript is not installed (npm ci in javascript/).");
const compiled = spawnSync(process.execPath, [tsc, "-p", join(root, "tsconfig.build.json")], { cwd: root, encoding: "utf8" });
if (compiled.status !== 0) throw new Error(`tsc failed:\n${compiled.stdout}${compiled.stderr}`);

// 2. the reference client, unchanged
const clientBytes = readFileSync(clientSource);
mkdirSync(join(dist, "src"), { recursive: true });
writeFileSync(join(dist, "src", "acl-client.mjs"), clientBytes);
const bridge = join(dist, "src", "client-bridge.js");
const before = readFileSync(bridge, "utf8");
const marker = '"../vendor/acl-client.mjs"';
if (before.split(marker).length !== 2) throw new Error("client-bridge.js must import the reference client exactly once.");
writeFileSync(bridge, before.replace(marker, '"./acl-client.mjs"'));

// the language-neutral example instrument travels with the kit (it is not compiled)
cpSync(join(root, "kit", "examples"), join(dist, "kit", "examples"), { recursive: true });

// declaration files keep the .ts extension in relative specifiers; a consumer cannot resolve those, so point them at the emitted .js
const walkAll = (dir) => readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? walkAll(join(dir, name)) : [join(dir, name)]));
for (const file of walkAll(dist).filter((f) => f.endsWith(".d.ts"))) {
  const text = readFileSync(file, "utf8");
  const fixed = text.replace(/(from\s+|import\s*\(\s*|import\s+)(["'])(\.{1,2}\/[^"']+)\.ts(["'])/g, "$1$2$3.js$4");
  if (fixed !== text) writeFileSync(file, fixed);
}

// 4. nothing may import outside dist/ or from a bare module
const problems = [];
const walk = (dir) => readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? walk(join(dir, name)) : [join(dir, name)]));
for (const file of walk(dist).filter((f) => /\.(m?js|d\.ts)$/.test(f))) {
  const text = readFileSync(file, "utf8");
  for (const match of text.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)) {
    const spec = match[1];
    if (spec.startsWith("node:")) continue;
    if (!spec.startsWith(".")) {
      problems.push(`${relative(dist, file)} imports the bare module '${spec}'`);
      continue;
    }
    const target = resolve(dirname(file), spec);
    if (relative(dist, target).startsWith("..")) problems.push(`${relative(dist, file)} imports '${spec}', outside the package`);
    else if (!existsSync(target)) problems.push(`${relative(dist, file)} imports '${spec}', which does not exist`);
  }
}
if (problems.length > 0) throw new Error(`The build is not self-contained:\n${problems.join("\n")}`);

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const tsVersion = JSON.parse(readFileSync(join(root, "node_modules", "typescript", "package.json"), "utf8")).version;
writeFileSync(
  join(dist, "BUILD-MANIFEST.json"),
  `${JSON.stringify({ package: pkg.name, version: pkg.version, typescript: tsVersion, referenceClient: { source: "vendor/acl-client.mjs", sha256: sha256(clientBytes), copiedUnchanged: true }, files: walk(dist).map((f) => relative(dist, f).replaceAll("\\", "/")).filter((f) => f !== "BUILD-MANIFEST.json").sort() }, null, 2)}\n`,
);
console.log(`built ${walk(dist).length} files into dist/ (typescript ${tsVersion}); reference client copied unchanged (sha256 ${sha256(clientBytes).slice(0, 12)}...)`);
} finally {
  release();
}
