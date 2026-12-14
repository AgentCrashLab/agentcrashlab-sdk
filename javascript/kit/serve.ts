// Serves an in-process adapter over acl-adapter-protocol/1, so a JavaScript adapter can be run as an external process by the kit exactly
// as an adapter in another language would be. It listens on 127.0.0.1 only, on a port the system picks, and answers only requests that
// carry the nonce the kit gave it. It is a test fixture, not a service: nothing here is reachable from another machine.
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { AdapterRun, AdapterUnderTest } from "./adapter.ts";
import { ADAPTER_PROTOCOL, HANDSHAKE_KEY, MAX_MESSAGE_BYTES, NONCE_ENV, NONCE_HEADER, OPERATIONS, type Operation } from "./protocol.ts";

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export async function serveAdapter(adapter: AdapterUnderTest, nonce = process.env[NONCE_ENV] ?? ""): Promise<{ port: number; close(): Promise<void> }> {
  if (nonce.length < 16) throw new Error(`${NONCE_ENV} is missing or too short: refusing to listen without a nonce.`);
  const sessions = new Map<string, AdapterRun>();
  let counter = 0;
  const server = createServer(async (req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
      const given = req.headers[NONCE_HEADER];
      if (typeof given !== "string" || !same(given, nonce)) return send(403, { ok: false, error: { message: "bad nonce" } });
      const match = /^\/v1\/([a-z_]+)$/.exec(req.url ?? "");
      if (req.method !== "POST" || !match || !(OPERATIONS as readonly string[]).includes(match[1])) return send(404, { ok: false, error: { message: "unknown operation" } });
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_MESSAGE_BYTES) return send(413, { ok: false, error: { message: "message too large" } });
        chunks.push(chunk as Buffer);
      }
      const message = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      const op = match[1] as Operation;
      const run = (): AdapterRun => {
        const found = sessions.get(String(message.session));
        if (!found) throw new Error("unknown session");
        return found;
      };
      switch (op) {
        case "hello": return send(200, { ok: true, result: { protocol: ADAPTER_PROTOCOL, name: adapter.name, version: adapter.version, ...(adapter.recipe ? { recipe: adapter.recipe } : {}) } });
        case "ping": return send(200, { ok: true, result: {} });
        case "open": {
          const opened = await adapter.open({ baseUrl: message.baseUrl, apiKey: message.apiKey, campaignId: message.campaignId, claimQuotaRetry: message.claimQuotaRetry });
          const id = `s${++counter}`;
          sessions.set(id, opened);
          return send(200, { ok: true, result: { session: id } });
        }
        case "agent_input": return send(200, { ok: true, result: { value: await run().agentInput() } });
        case "framework_tools": return send(200, { ok: true, result: { value: await run().frameworkTools() } });
        case "call": return send(200, { ok: true, result: await run().call(message.tool, message.args) });
        case "call_batch": return send(200, { ok: true, result: { results: await run().callBatch(message.calls) } });
        case "fail": await run().fail(new Error(String(message.message))); return send(200, { ok: true, result: {} });
        case "captured": return send(200, { ok: true, result: { lines: await run().captured() } });
        case "report": return send(200, { ok: true, result: await run().report() });
        case "close": await run().close?.(); sessions.delete(String(message.session)); return send(200, { ok: true, result: {} });
        case "shutdown": send(200, { ok: true, result: {} }); setTimeout(() => process.exit(0), 20); return;
      }
    } catch (error) {
      send(200, { ok: false, error: { message: error instanceof Error ? error.message.slice(0, 300) : "error" } });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { port, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

/** For a process entry point: listens, prints the handshake line, and keeps running until the kit says `shutdown`. */
export async function runAdapterServer(adapter: AdapterUnderTest): Promise<void> {
  const { port } = await serveAdapter(adapter);
  process.stdout.write(`${JSON.stringify({ [HANDSHAKE_KEY]: { protocol: ADAPTER_PROTOCOL, port } })}\n`);
}
