// Minimal Agent Crash Lab run with the JavaScript SDK, using a toy "agent" (no model, no provider key, no cost).
//
// Requires Node 24+, an authorised runner key (campaigns:run) from a private-beta account and the id of a campaign that is ready.
//
//   export ACL_BASE_URL=https://<your lab>      // https required; http only on 127.0.0.1 / localhost
//   export ACL_RUNNER_KEY=acl_...               // never commit it
//   export ACL_CAMPAIGN_ID=<campaign id>
//   node quickstart.mjs
//
// Replace toyAgent with your own agent. Give it run.brief (the task and the tools, exactly as the lab sent them) and nothing else, and
// forward every tool call it makes to run.attemptTool. The SDK sends each call once, never waits, never retries and never repairs an
// argument: a simulated failure is the test.
import { AclLab, AclClaimError, AclSdkError, AclTransportError } from "@agentcrashlab/client";

/** Arguments that satisfy a tool's input schema: the first allowed value, or a plain placeholder. A toy, not an agent. */
function placeholderArguments(schema = {}) {
  const values = {};
  for (const [name, spec] of Object.entries(schema.properties ?? {})) {
    if (spec.enum) values[name] = spec.enum[0];
    else if (spec.type === "integer") values[name] = spec.default ?? spec.minimum ?? 1;
    else if (spec.type === "boolean") values[name] = false;
    else values[name] = "toy_agent_value";
  }
  return values;
}

/** The tool calls a very simple agent decides to make. Replace it with your own agent. */
function* toyAgent(brief) {
  const tools = new Map(brief.tools.map((tool) => [tool.name, tool]));
  for (const [name, tool] of tools) {
    if (name !== "submit_report") { yield [name, placeholderArguments(tool.inputSchema)]; break; }
  }
  if (tools.has("submit_report")) yield ["submit_report", placeholderArguments(tools.get("submit_report").inputSchema)];
}

const lab = new AclLab({ baseUrl: process.env.ACL_BASE_URL, apiKey: process.env.ACL_RUNNER_KEY });
const campaign = process.env.ACL_CAMPAIGN_ID;

let run;
try {
  await lab.connection(campaign, { requireRunnerOnly: true }); // asks the lab what this key may do; a key with other scopes is refused
  run = await lab.claim(campaign);
} catch (error) {
  if (error instanceof AclClaimError) console.error("claim confirmed but unusable:", error.reason, error.cleanup);
  else if (error instanceof AclTransportError) console.error("claim outcome unknown:", error.reason); // not repeated
  else if (error instanceof AclSdkError) console.error("not started:", error.code); // refused or misconfigured, for example 401 invalid_credentials or 409 no_pending_runs
  else throw error;
  process.exit(2);
}
try {
  for (const [tool, args] of toyAgent(run.brief)) {
    const outcome = await run.attemptTool(tool, args);
    if (outcome.outcome === "answered") { // any HTTP status: exactly what the lab sent
      console.log(tool, "->", outcome.status, JSON.stringify(outcome.body).slice(0, 120));
      if (outcome.runEnded) break;
    } else if (outcome.outcome === "unknown") console.log(tool, "-> unknown outcome:", outcome.reason); // NOT repeated
    else console.log(tool, "-> not sent:", outcome.reason); // refused before sending: nothing reached the lab
  }
} finally {
  const closed = await lab.abortOpenRuns(); // a run the agent did not end is given up; each run is reported on its own
  console.log("closed:", closed.closed, "already closed:", closed.alreadyClosed, "still open:", closed.stillOpen, "unknown:", closed.unknown);
}
