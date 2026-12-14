// UNSAFE, FOR TESTS ONLY.
//
// This entry point lets a test replace the HTTP transport or the claim-wait timer. Whatever code is injected receives the runner key and
// every run token. Code controlled by the client is not a trusted environment: the SDK does not sandbox it, does not promise isolation
// from it, and can only refuse answers that betray it (a redirected response). Do not use this entry in production code, and never inject
// a transport you do not control.
import { AclLab, type AclLabOptions } from "./lab.ts";
import { TESTING_HOOKS, type TestingHooks } from "./internal.ts";

export type { TestingHooks } from "./internal.ts";

export function createLabWithTestingHooks(options: AclLabOptions, hooks: TestingHooks): AclLab {
  return new AclLab({ ...options, [TESTING_HOOKS]: hooks } as AclLabOptions);
}
