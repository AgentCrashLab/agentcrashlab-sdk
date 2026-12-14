import type { AnswerClass, Json } from "./types.ts";

/** Infrastructure codes of the agent-plane route (responses-and-errors.md, "closed list rule"). `forbidden` is handled below. */
const INFRA_CODES = new Set([
  "invalid_json", "invalid_request", "unsupported_action", "invalid_credentials", "authentication_required", "not_found",
  "concurrent_update", "run_expired", "simulation_closed", "report_conflict", "payload_too_large", "state_limit_reached",
  "unsupported_media_type", "action_limit_reached", "internal_error",
]);
const F2_CODES = new Set(["invalid_json", "invalid_request", "unsupported_action", "payload_too_large", "unsupported_media_type"]);

export type Classified = { kind: "answer"; failureClass: AnswerClass } | { kind: "unknown"; reason: string };

/**
 * Classifies a complete agent-plane answer. Classification is metadata for reports: the answer is always returned unchanged.
 * Anything the lab does not produce (non-JSON, an error status without an `error` code, a redirect, a 500) is `unknown` (F4).
 */
export function classifyAgentAnswer(status: number, body: Json | undefined, parsedAsJson: boolean): Classified {
  if (status >= 200 && status < 300) {
    return parsedAsJson && body !== null && typeof body === "object" && !Array.isArray(body) ? { kind: "answer", failureClass: "ok" } : { kind: "unknown", reason: "non_lab_answer" };
  }
  const obj = parsedAsJson && body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, Json>) : null;
  const code = obj && typeof obj.error === "string" ? obj.error : null;
  if (code === null) return { kind: "unknown", reason: "non_lab_answer" };
  if (code === "internal_error") return { kind: "unknown", reason: "lab_internal_error" };
  if (status < 400 || status >= 600) return { kind: "unknown", reason: "non_lab_answer" };
  if (code === "forbidden") return { kind: "answer", failureClass: typeof obj?.message === "string" ? "F1" : "F3" };
  if (INFRA_CODES.has(code)) return { kind: "answer", failureClass: F2_CODES.has(code) ? "F2" : "F3" };
  // Any 400 is a rejection of the input (verbatim, no repair); any other code the lab does not list is a scenario answer.
  return { kind: "answer", failureClass: status === 400 ? "F2" : "F1" };
}

/** True when the lab says the run is over: the report was accepted, or the action budget closed it. */
export function runEndedBy(status: number, body: Json | undefined, tool: string): boolean {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return false;
  const closed = (body as Record<string, Json>).closed === true;
  if (closed) return true;
  return tool === "submit_report" && status >= 200 && status < 300;
}
