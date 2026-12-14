import { AclConfigError, AclTransportError } from "./errors.ts";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type TransportOptions = {
  origin: string;
  /**
   * NOT part of the public API (see unsafe-testing.ts). Whatever is put here receives the runner key and the run token and is trusted
   * to keep them. The SDK cannot make arbitrary client code safe; it can only refuse answers that show the code broke the rules.
   */
  fetchImpl?: FetchLike;
  /** Per-request timeout in milliseconds. A declared setting, not a hidden retry timer. Default 30000. */
  timeoutMs?: number;
  /** Largest accepted response body. Default 1 MiB. */
  maxResponseBytes?: number;
};

/**
 * The only fetch the SDK uses. It
 *  - sends a request only to the configured origin (nothing else is ever contacted),
 *  - never follows a redirect (redirect: "manual"; a 3xx is surfaced as an unusable answer, so no credential travels to another origin),
 *  - never sends cookies or other ambient credentials,
 *  - enforces a timeout and a response size cap,
 *  - maps every failure to AclTransportError, whose message names no URL and no header.
 * It makes exactly one network attempt per call: there is no retry here.
 * Written for Node 24 (the platform fetch). A browser's fetch reports a manual redirect as an opaque response; that is treated the same way.
 */
export function hardenedFetch(options: TransportOptions) {
  const fetchImpl: FetchLike = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxBytes = options.maxResponseBytes ?? 1_048_576;
  return async (input: string, init?: RequestInit): Promise<Response> => {
    if (new URL(input).origin !== options.origin) throw new AclConfigError("foreign_origin", "Refused a request to an origin other than the configured one. Nothing was sent.");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(input, { ...init, redirect: "manual", credentials: "omit", signal: controller.signal });
    } catch {
      clearTimeout(timer);
      throw new AclTransportError(controller.signal.aborted ? "timeout" : "network_error", true);
    }
    try {
      // An answer that came from a redirect, or from another origin, shows the transport did not honour redirect: "manual".
      // The request already left; all that can be done is to refuse the answer.
      let foreign = false;
      try {
        foreign = response.redirected === true || response.type === "opaqueredirect" || (typeof response.url === "string" && response.url !== "" && new URL(response.url).origin !== options.origin);
      } catch {
        foreign = true;
      }
      if (foreign || (response.status >= 300 && response.status < 400)) {
        await response.body?.cancel().catch(() => {});
        throw new AclTransportError("unexpected_redirect", true);
      }
      const declared = Number(response.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > maxBytes) {
        await response.body?.cancel().catch(() => {});
        throw new AclTransportError("response_too_large", true);
      }
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new AclTransportError("response_too_large", true);
          }
          chunks.push(value);
        }
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return new Response(bytes, { status: response.status, headers: response.headers });
    } catch (error) {
      if (error instanceof AclTransportError) throw error;
      throw new AclTransportError(controller.signal.aborted ? "timeout" : "network_error", true);
    } finally {
      clearTimeout(timer);
    }
  };
}
