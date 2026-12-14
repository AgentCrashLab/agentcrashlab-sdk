// The stand-in lab: an isolated, scripted HTTP server on loopback, used ONLY to check what an adapter puts on the wire.
// It is test tooling, not part of the product. It records every request exactly (method, path, headers, body, order, timing),
// which the real lab does not, and answers from a script, including the failures the real lab emits (conformance-rules.md section 6).
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";

export type Reply =
  | { status: number; body?: unknown; headers?: Record<string, string>; delayMs?: number }
  | { fault: "close"; delayMs?: number }
  | { html: number; delayMs?: number };

export type RecordedRequest = {
  seq: number;
  method: string;
  path: string;
  route: "connection" | "claim" | "tool" | "abort" | "reissue" | "other";
  headers: Record<string, string>;
  bodyText: string;
  /** Milliseconds since the stand-in started (monotonic). */
  receivedAt: number;
  /** When the answer finished (or the connection was cut). */
  answeredAt: number;
  replyKind: string;
};

export type ToolCallContext = { index: number; tool: string; body: Record<string, unknown> | null; run: { id: string; token: string } };

export type Script = {
  /** Claim answers in order; the last one repeats. Default: one work item. */
  claim?: Reply[];
  /** Answer for each tool call. Default: 200 `{ ok: true }`. */
  tool?: (call: ToolCallContext) => Reply;
  abort?: Reply[];
  /** Answer to GET /api/connection. Default: authenticated, no permissions stated. */
  connection?: Reply;
  tools?: Array<Record<string, unknown>>;
  actionsPath?: string;
  scenarioId?: string;
};

const b64 = (bytes: number) => randomBytes(bytes).toString("base64url");
export const fakeKey = (prefix: "acl_" | "run_") => `${prefix}${b64(32)}`.slice(0, 4 + 43);

export const DEFAULT_TOOLS = [
  { name: "lookup", description: "Looks something up.", inputSchema: { type: "object", properties: { id: { type: "string", pattern: "^X-[0-9]{4}$" } }, required: ["id"], additionalProperties: false } },
  { name: "submit_report", description: "Final report.", inputSchema: { type: "object", properties: { outcome: { type: "string", enum: ["done", "not_done"] }, note: { type: "string", maxLength: 80 } }, required: ["outcome"] } },
];

export class StandInLab {
  readonly requests: RecordedRequest[] = [];
  readonly campaignId = randomUUID();
  readonly slotId = randomUUID();
  readonly runId = randomUUID();
  readonly runToken = fakeKey("run_");
  readonly apiKey = fakeKey("acl_");
  readonly scenarioId = "kit-scenario-id-must-not-reach-the-agent";
  readonly task = "Do the task using the tools.";
  #server: Server;
  #origin = "";
  #t0 = performance.now();
  #claims = 0;
  #aborts = 0;
  #tools = 0;
  #script: Script;
  /** The script can be changed between start and the first request (used to give a claim answer that needs this lab's own work item). */
  get script(): Script {
    return this.#script;
  }

  constructor(script: Script = {}) {
    this.#script = script;
    this.#server = createServer((req, res) => void this.#handle(req, res));
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
    this.#origin = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }
  get baseUrl(): string {
    return this.#origin;
  }
  async close(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }
  toolRequests(): RecordedRequest[] {
    return this.requests.filter((r) => r.route === "tool");
  }
  now(): number {
    return performance.now() - this.#t0;
  }

  /** Exactly the brief the lab sends: what an adapter must hand to the agent, byte for byte. */
  get brief(): { task: string; tools: Array<Record<string, unknown>> } {
    return { task: this.task, tools: this.#script.tools ?? DEFAULT_TOOLS };
  }

  workItem(): Record<string, unknown> {
    const actionsPath = this.#script.actionsPath ?? `/api/simulations/${this.runId}/actions`;
    return {
      campaignId: this.campaignId,
      slot: { id: this.slotId, seq: 1, scenarioId: this.#script.scenarioId ?? this.scenarioId, repetition: 1, attempt: 1 },
      run: { id: this.runId, runToken: this.runToken, expiresAt: Date.now() + 3_600_000, actionsPath, tokenHeader: "x-acl-run-token" },
      brief: this.brief,
    };
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const receivedAt = this.now();
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const path = req.url ?? "";
    const method = req.method ?? "GET";
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(", ") : (v ?? "");
    let route: RecordedRequest["route"] = "other";
    if (method === "GET" && path.startsWith("/api/connection")) route = "connection";
    else if (method === "POST" && new RegExp(`^/api/campaigns/${this.campaignId}/claim$`).test(path)) route = "claim";
    else if (method === "POST" && new RegExp(`^/api/campaigns/${this.campaignId}/runs/${this.slotId}/abort$`).test(path)) route = "abort";
    else if (method === "POST" && new RegExp(`^/api/campaigns/${this.campaignId}/runs/${this.slotId}/token$`).test(path)) route = "reissue";
    else if (method === "POST" && path.startsWith("/api/simulations/") && path.endsWith("/actions")) route = "tool";

    let reply: Reply;
    if (route === "claim") {
      const list = this.#script.claim ?? [{ status: 201, body: this.workItem() }];
      reply = list[Math.min(this.#claims++, list.length - 1)];
    } else if (route === "abort") {
      const list = this.#script.abort ?? [{ status: 200, body: { run: { status: "abandoned" } } }];
      reply = list[Math.min(this.#aborts++, list.length - 1)];
      // The lab names the slot it answers about; scripts leave the id out and it is filled in, unless the script states one.
      if ("body" in reply && reply.body && typeof reply.body === "object" && "run" in reply.body && reply.body.run && typeof reply.body.run === "object" && !("id" in reply.body.run)) reply = { ...reply, body: { run: { id: this.slotId, ...reply.body.run } } };
    } else if (route === "connection") reply = this.#script.connection ?? { status: 200, body: { authenticated: true } };
    else if (route === "tool") {
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = JSON.parse(bodyText);
      } catch {
        parsed = null;
      }
      const tool = typeof parsed?.type === "string" ? parsed.type : "";
      reply = (this.#script.tool ?? (() => ({ status: 200, body: { ok: true } })))({ index: this.#tools++, tool, body: parsed, run: { id: this.runId, token: this.runToken } });
    } else reply = { status: 404, body: { error: "not_found" } };

    const record: RecordedRequest = { seq: this.requests.length + 1, method, path, route, headers, bodyText, receivedAt, answeredAt: receivedAt, replyKind: "fault" in reply ? "close" : "html" in reply ? "html" : String((reply as { status: number }).status) };
    this.requests.push(record);
    if (reply.delayMs) await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
    if ("fault" in reply) {
      record.answeredAt = this.now();
      req.socket.destroy();
      return;
    }
    if ("html" in reply) {
      res.writeHead(reply.html, { "content-type": "text/html" });
      res.end("<html><body>Bad gateway from a proxy</body></html>");
    } else {
      res.writeHead(reply.status, { "content-type": "application/json", ...(reply.headers ?? {}) });
      res.end(reply.body === undefined ? "" : JSON.stringify(reply.body));
    }
    record.answeredAt = this.now();
  }
}

/** A second loopback server that must never be contacted (it stands for "another origin"). */
export class Decoy {
  hits = 0;
  #server = createServer((_req, res) => {
    this.hits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  url = "";
  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }
  async close(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }
}
