import type { FetchLike } from "./transport.ts";

/**
 * The key under which test-only hooks reach the AclLab constructor. It is a private symbol: it is not exported from the package's main
 * entry, so ordinary code cannot supply a transport by accident or by an options object coming from configuration. The only way to use
 * it is the separate entry point `unsafe-testing`, whose name says what it is.
 */
export const TESTING_HOOKS: unique symbol = Symbol("acl.testing-hooks");

export type TestingHooks = {
  /** Replaces the platform fetch. It receives the runner key and the run token. Not an isolation boundary. */
  fetch?: FetchLike;
  /** Replaces the timer used only by claim's declared quota wait. */
  sleep?: (ms: number) => Promise<void>;
};
