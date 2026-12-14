// Minimal HTTP client for the two planes the SDK uses (runner and agent). Plain ES module, no dependencies.
//
// It holds two kinds of credential and keeps them apart:
//   - the runner key (runner plane): claims a run, re-issues a lost run token, aborts a run. Never sent to the agent plane.
//   - the run token (agent plane): given to the agent for exactly one run. Never sent to the runner plane.
// Neither credential appears in an error message, a log line or a returned object.

export class AclError extends Error {
  constructor(status, code, body) {
    super(`HTTP ${status}${code ? ` (${code})` : ""}`);
    this.name = "AclError";
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

const EXPOSED = ["retry-after", "etag", "age", "expires", "last-modified", "location", "warning", "x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset"];

export class AclClient {
  #base;
  #key;
  #fetch;

  /** @param {{ baseUrl: string, apiKey: string, fetch?: typeof fetch }} options */
  constructor({ baseUrl, apiKey, fetch: fetchImpl }) {
    if (!/^https?:\/\//.test(baseUrl)) throw new Error("baseUrl must be an http(s) URL");
    if (typeof apiKey !== "string" || !apiKey.startsWith("acl_")) throw new Error("apiKey must be an acl_ key");
    this.#base = baseUrl.replace(/\/+$/, "");
    this.#key = apiKey;
    this.#fetch = fetchImpl ?? ((input, init) => fetch(input, init));
  }

  async #runner(method, path, { body, headers = {} } = {}) {
    const response = await this.#fetch(`${this.#base}${path}`, {
      method,
      headers: { "x-acl-api-key": this.#key, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    if (!response.ok) throw new AclError(response.status, typeof parsed?.error === "string" ? parsed.error : null, parsed);
    return parsed;
  }

  // ----- the work -----
  /** Takes the next pending run: { campaignId, slot, run: { id, runToken, expiresAt, actionsPath, tokenHeader }, brief: { task, tools } }. */
  claim(campaignId) { return this.#runner("POST", `/api/campaigns/${campaignId}/claim`); }
  /** A lost run token can be replaced only while the agent has made no call. */
  reissueToken(campaignId, slotId) { return this.#runner("POST", `/api/campaigns/${campaignId}/runs/${slotId}/token`); }
  /** Gives up a run: it is closed and the slot is marked abandoned. */
  abortRun(campaignId, slotId) { return this.#runner("POST", `/api/campaigns/${campaignId}/runs/${slotId}/abort`).then((r) => r.run); }

  /**
   * Agent plane: one tool call of one run, authenticated with the run token ONLY (the API key is not sent).
   * Returns exactly what the agent may see: the HTTP status, the JSON body and the few response headers a client acts on.
   */
  async callTool(run, tool, args = {}) {
    const response = await this.#fetch(`${this.#base}${run.actionsPath}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-acl-run-token": run.runToken },
      body: JSON.stringify({ type: tool, ...args }),
    });
    const text = await response.text();
    let body = text;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      /* keep the text */
    }
    const headers = {};
    for (const name of EXPOSED) if (response.headers.has(name)) headers[name] = response.headers.get(name);
    return { status: response.status, body, headers };
  }
}
