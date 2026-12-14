// Misbehaving external adapters, to prove the harness contains them. Plain JavaScript on purpose: no import from the kit.
//   hang       never prints the handshake            -> the start-up timeout must fire and the process must be killed
//   garbage    prints a handshake, then answers with text that is not the protocol
//   env        answers hello with the name of a variable the kit must NOT have passed on
//   orphan     prints a handshake, starts a grandchild that sleeps for a long time, and ignores `shutdown` -> the whole tree must die
import { createServer } from "node:http";
import { spawn } from "node:child_process";

const kind = process.argv[2];
if (kind === "hang") setInterval(() => undefined, 1000);
else {
  const server = createServer((req, res) => {
    if (kind === "garbage") {
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end("this is not json");
    }
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: { protocol: "acl-adapter-protocol/1", name: `${kind}${process.env.ACL_TEST_SECRET ? " LEAKED-ENV" : ""}`, version: "0" } }));
    });
  });
  server.listen(0, "127.0.0.1", () => {
    if (kind === "orphan") {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      process.stderr.write(`grandchild ${child.pid}\n`);
    }
    process.stdout.write(`${JSON.stringify({ acl_adapter: { protocol: "acl-adapter-protocol/1", port: server.address().port } })}\n`);
  });
}
