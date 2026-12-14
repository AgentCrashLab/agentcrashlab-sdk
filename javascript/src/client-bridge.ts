// The only place that touches the minimal HTTP client (vendor/acl-client.mjs). That file is plain JavaScript with no
// declarations and is NOT duplicated here: the build copies it, byte for byte, next to the compiled output and rewrites this one import
// (scripts/build.mjs, checked by tests/package.test.ts). Everything the SDK needs from it is given a type here.
import type { FetchLike } from "./transport.ts";
import type { WorkItem } from "./types.ts";

// @ts-ignore TS7016: the reference client has no declaration file; the surface used is typed below.
import * as raw from "../vendor/acl-client.mjs";

/** The error the reference client throws for an HTTP refusal on the control plane. */
export interface ClientHttpError extends Error {
  status: number;
  code: string | null;
  body: unknown;
}

/** The part of the reference client the SDK uses. */
export interface ReferenceClient {
  claim(campaignId: string): Promise<WorkItem>;
  reissueToken(campaignId: string, slotId: string): Promise<WorkItem>;
  abortRun(campaignId: string, slotId: string): Promise<unknown>;
  callTool(run: { actionsPath: string; runToken: string }, tool: string, args?: unknown): Promise<{ status: number; body: unknown; headers: Record<string, string> }>;
}

export type ReferenceClientConstructor = new (options: { baseUrl: string; apiKey: string; fetch: FetchLike }) => ReferenceClient;

export const AclClient = (raw as { AclClient: unknown }).AclClient as ReferenceClientConstructor;
const AclError = (raw as { AclError: unknown }).AclError as new (...args: never[]) => ClientHttpError;

export function isClientHttpError(error: unknown): error is ClientHttpError {
  return error instanceof AclError;
}
