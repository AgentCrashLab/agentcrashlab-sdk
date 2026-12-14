import { AclConfigError } from "./errors.ts";

/** Loopback hosts, the only place plain HTTP is allowed (local development). */
function isLoopback(hostname: string): boolean {
  const host = hostname.startsWith("[") ? hostname.slice(1, -1) : hostname;
  if (host === "localhost" || host === "::1") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

export type ValidatedBase = { base: string; origin: string };

/**
 * Accepts https URLs, and http URLs only on a loopback host. Refuses credentials in the URL, a query or a fragment.
 * The base keeps an optional path prefix; the trailing slash is removed.
 */
export function validateBaseUrl(raw: unknown, options: { allowInsecureLoopback?: boolean } = {}): ValidatedBase {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) throw new AclConfigError("invalid_base_url", "baseUrl must be a URL string.");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AclConfigError("invalid_base_url", "baseUrl is not a valid URL.");
  }
  if (url.username !== "" || url.password !== "") throw new AclConfigError("credentials_in_url", "baseUrl must not contain credentials.");
  if (url.search !== "" || url.hash !== "") throw new AclConfigError("invalid_base_url", "baseUrl must not have a query or a fragment.");
  if (url.protocol === "https:") {
    // allowed everywhere
  } else if (url.protocol === "http:") {
    if (options.allowInsecureLoopback === false || !isLoopback(url.hostname)) {
      throw new AclConfigError("insecure_transport", "Plain http is allowed only on a loopback address (127.0.0.0/8, ::1, localhost). Use https.");
    }
  } else {
    throw new AclConfigError("invalid_base_url", "baseUrl must be http(s).");
  }
  const base = url.origin + url.pathname.replace(/\/+$/, "");
  return { base, origin: url.origin };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ACTIONS_PATH = /^\/api\/simulations\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/actions$/;

/** The lab only ever sends a path on its own origin. An absolute URL, a query or anything but the actions route is refused before any request. */
export function resolveActionsPath(base: string, actionsPath: unknown): string {
  if (typeof actionsPath !== "string" || !ACTIONS_PATH.test(actionsPath)) {
    throw new AclConfigError("invalid_actions_path", "The lab sent an actions path that is not a path on its own origin. Nothing was sent.");
  }
  return base + actionsPath;
}

export function assertUuid(value: unknown, name: string): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new AclConfigError("invalid_id", `${name} must be a UUID.`);
  return value;
}
