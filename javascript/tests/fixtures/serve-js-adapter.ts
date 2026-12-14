// A JavaScript adapter run as an external process over acl-adapter-protocol/1 (the reference adapter, or one named defect).
//   node --experimental-strip-types --no-warnings tests/fixtures/serve-js-adapter.ts [--defect name] [--mode concurrent]
import { createReferenceAdapter, runAdapterServer } from "../../kit/index.ts";
import { DEFECTS } from "../defective.ts";

const args = process.argv.slice(2);
const flag = (name: string) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : undefined);
const defect = flag("defect");
if (defect && !DEFECTS[defect]) throw new Error(`unknown defect ${defect}`);
const mode = (flag("mode") ?? "sequential") as "sequential" | "concurrent";
await runAdapterServer(defect ? DEFECTS[defect].build() : createReferenceAdapter({ parallelMode: mode }));
