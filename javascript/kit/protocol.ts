// acl-adapter-protocol/1: how the conformance kit drives an adapter that lives in another process, in any language.
// Documented in docs/contract/adapter-protocol.md. The kit owns the rules and the stand-in lab; an external adapter owns only the
// small server below, which maps each message onto the adapter code under test.
//
//   transport   HTTP on 127.0.0.1, JSON bodies, `POST /v1/<operation>`, header `x-acl-kit-nonce` carrying the nonce the kit put in the
//               adapter's environment (ACL_KIT_NONCE). A request without it is refused.
//   handshake   the adapter prints ONE line on stdout, `{"acl_adapter":{"protocol":"acl-adapter-protocol/1","port":<n>}}`, when it listens.
//   answer      `{"ok":true,"result":...}` or `{"ok":false,"error":{"message":"..."}}`.
import type { AdapterReportView, AdapterResult } from "./adapter.ts";

export const ADAPTER_PROTOCOL = "acl-adapter-protocol/1";
export const HANDSHAKE_KEY = "acl_adapter";
export const NONCE_HEADER = "x-acl-kit-nonce";
export const NONCE_ENV = "ACL_KIT_NONCE";
export const PROTOCOL_ENV = "ACL_KIT_PROTOCOL";
export const MAX_MESSAGE_BYTES = 1_048_576;

export const OPERATIONS = ["hello", "ping", "open", "agent_input", "framework_tools", "call", "call_batch", "fail", "captured", "report", "close", "shutdown"] as const;
export type Operation = (typeof OPERATIONS)[number];

export type Hello = { protocol: typeof ADAPTER_PROTOCOL; name: string; version: string; recipe?: string };

export type Envelope<T> = { ok: true; result: T } | { ok: false; error: { message: string } };

/** Thrown when what an external adapter sent does not follow the protocol. The rule that hit it fails with this message. */
export class ProtocolError extends Error {
  constructor(message: string) {
    super(`protocol violation: ${message}`);
    this.name = "ProtocolError";
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

export function parseHello(value: unknown): Hello {
  if (!isObject(value) || value.protocol !== ADAPTER_PROTOCOL || typeof value.name !== "string" || typeof value.version !== "string") throw new ProtocolError(`hello must name protocol ${ADAPTER_PROTOCOL}, a name and a version`);
  if (value.recipe !== undefined && typeof value.recipe !== "string") throw new ProtocolError("hello.recipe must be a string");
  return { protocol: ADAPTER_PROTOCOL, name: value.name, version: value.version, ...(value.recipe === undefined ? {} : { recipe: value.recipe }) };
}

export function parseAdapterResult(value: unknown): AdapterResult {
  if (!isObject(value)) throw new ProtocolError("a call result must be an object");
  if (value.outcome === "answered") {
    if (typeof value.status !== "number" || !Number.isInteger(value.status) || !isObject(value.headers)) throw new ProtocolError("an answered result needs an integer status and a headers object");
    return value as AdapterResult;
  }
  if (value.outcome === "unknown") return value as AdapterResult;
  if (value.outcome === "local") {
    if (typeof value.reason !== "string") throw new ProtocolError("a local result needs a reason");
    return value as AdapterResult;
  }
  throw new ProtocolError("outcome must be answered, unknown or local");
}

export function parseReport(value: unknown): AdapterReportView {
  if (!isObject(value) || !isObject(value.declared) || !isObject(value.declaredCounters)) throw new ProtocolError("a report needs declared and declaredCounters objects");
  for (const [k, v] of Object.entries(value.declared)) if (typeof v !== "string") throw new ProtocolError(`declared.${k} must be a string`);
  for (const [k, v] of Object.entries(value.declaredCounters)) if (typeof v !== "number") throw new ProtocolError(`declaredCounters.${k} must be a number`);
  return value as unknown as AdapterReportView;
}

export function parseStringList(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) throw new ProtocolError(`${what} must be an array of strings`);
  return value as string[];
}
