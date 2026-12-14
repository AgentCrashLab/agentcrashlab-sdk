#!/usr/bin/env node
// Runs the conformance kit against the reference adapter, an adapter module you supply, or an adapter in ANY language run as an external process.
//   node dist/kit/cli.js [--mode sequential|concurrent] [--recipe openai] [--catalogue <dir-or-file>] [--json]
//   node dist/kit/cli.js --adapter ./my-adapter.js [--json]                      (a JavaScript module whose default export is an AdapterUnderTest)
//   node dist/kit/cli.js [--json] [--startup-timeout ms] [--total-timeout ms] -- python my_adapter.py   (external adapter, acl-adapter-protocol/1)
// Nothing is contacted but a stand-in lab on 127.0.0.1. No model, no real credential, no network service is offered.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createReferenceAdapter, launchExternalAdapter, runConformance, type AdapterUnderTest, type ExternalAdapter } from "./index.ts";

const argv = process.argv.slice(2);
const separator = argv.indexOf("--");
const args = separator === -1 ? argv : argv.slice(0, separator);
const external = separator === -1 ? [] : argv.slice(separator + 1);
const flag = (name: string) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? undefined : args[at + 1];
};
const mode = (flag("mode") ?? "sequential") as "sequential" | "concurrent";
if (mode !== "sequential" && mode !== "concurrent") throw new Error("--mode must be sequential or concurrent");

/** Tool-definition sets from a folder of agent-tools*.json files (each with a `tools` array) or from a single such file. */
function loadCatalogue(path: string): Array<Array<Record<string, unknown>>> {
  const files = statSync(path).isDirectory() ? readdirSync(path).filter((f) => /^agent-tools(-.*)?\.json$/.test(f)).map((f) => join(path, f)) : [path];
  return files.map((file) => {
    const tools = (JSON.parse(readFileSync(file, "utf8")) as { tools?: unknown }).tools;
    if (!Array.isArray(tools)) throw new Error(`${basename(file)} has no tools array`);
    return tools as Array<Record<string, unknown>>;
  });
}

let adapter: AdapterUnderTest;
let launched: ExternalAdapter | undefined;
const custom = flag("adapter");
if (external.length > 0) {
  launched = await launchExternalAdapter({ command: external[0], args: external.slice(1), startupTimeoutMs: Number(flag("startup-timeout") ?? 15_000), totalTimeoutMs: Number(flag("total-timeout") ?? 180_000) });
  adapter = launched;
} else if (custom) adapter = (await import(pathToFileURL(resolve(custom)).href)).default as AdapterUnderTest;
else adapter = createReferenceAdapter({ parallelMode: mode, recipe: flag("recipe"), strictJsonSchema: false });

let result;
try {
  const catalogue = flag("catalogue") ? loadCatalogue(resolve(flag("catalogue")!)) : undefined;
  result = await runConformance(adapter, { catalogue });
} finally {
  await launched?.dispose();
}
if (args.includes("--json")) console.log(JSON.stringify(result, null, 2));
else {
  console.log(`Adapter ${result.adapter.name} ${result.adapter.version} against ${result.contract}`);
  console.log(`Tool definitions compared by C-01: 2 built-in sets${result.catalogue.sets ? ` + ${result.catalogue.sets} catalogue sets (${result.catalogue.tools} tools)` : " only (pass --catalogue <folder> to include the real catalogue)"}`);
  for (const r of result.results) console.log(`${r.status.toUpperCase().padEnd(14)} ${r.id}  ${r.title}\n               ${r.detail}`);
  console.log(`\nVerdict: ${result.verdict.toUpperCase()}\n${result.statement}`);
}
process.exit(result.verdict === "pass" ? 0 : 1);
