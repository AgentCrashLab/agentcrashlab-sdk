// Errors of the SDK. None of them ever carries a credential, a request header, a request body or a URL with credentials,
// and none of them serialises the body a server sent (the body stays reachable on the object, never in JSON or in a log line).

export type FailureClass = "ok" | "F1" | "F2" | "F3" | "F4" | "F5";
export type Applied = "yes" | "no" | "unknown";
export type TransportReason = "network_error" | "timeout" | "unexpected_redirect" | "response_too_large" | "non_lab_answer" | "internal_error";

const CREDENTIAL_SHAPED = /\b(?:acl|run)_[A-Za-z0-9_-]{20,}/g;

/**
 * A JSON-safe, bounded copy of a runner-plane answer with anything shaped like a lab credential replaced. This is for the SDK's own
 * errors only. It is never applied to an agent-plane answer: those are delivered to the agent verbatim.
 */
export function redactForDiagnostics(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    const redacted = value.replace(CREDENTIAL_SHAPED, "[redacted]"); // redact first, then truncate (OBS-PY-02)
    return redacted.length > 500 ? `${redacted.slice(0, 500)}...` : redacted;
  }
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= 5) return "[truncated]";
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redactForDiagnostics(item, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 30)) out[key.replace(CREDENTIAL_SHAPED, "[redacted]")] = redactForDiagnostics(item, depth + 1);
    return out;
  }
  return undefined;
}

/** Base class. `code` is stable and safe to log. */
export class AclSdkError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
  /** Serialisation carries the stable fields only. */
  toJSON(): Record<string, unknown> {
    return { name: this.name, code: this.code, message: this.message };
  }
}

/** The SDK was configured wrongly (bad base URL, insecure transport, a path that is not the lab's, an unsupported option). Nothing was sent. */
export class AclConfigError extends AclSdkError {}

/** The SDK was used in a way the contract forbids (a call on a run it knows has ended, an unrepresentable call). Nothing was sent. */
export class AclUsageError extends AclSdkError {}

/**
 * The lab answered with a refusal on the runner plane. `failureClass` is F3 for infrastructure refusals.
 * `applied` says whether the lab guarantees the operation had no effect.
 * `body` is a redacted, bounded diagnostic copy. It is not enumerable, so it never reaches JSON.stringify or a default log line.
 */
export class AclHttpError extends AclSdkError {
  readonly status: number;
  readonly errorCode: string | null;
  declare readonly body: unknown;
  readonly failureClass: FailureClass;
  readonly applied: Applied;
  constructor(status: number, errorCode: string | null, body: unknown, failureClass: FailureClass, applied: Applied) {
    super(errorCode ?? "http_error", `HTTP ${status}${errorCode ? ` (${errorCode})` : ""}`);
    this.status = status;
    this.errorCode = errorCode;
    Object.defineProperty(this, "body", { value: redactForDiagnostics(body), enumerable: false, writable: false });
    this.failureClass = failureClass;
    this.applied = applied;
  }
  override toJSON(): Record<string, unknown> {
    return { name: this.name, code: this.code, message: this.message, status: this.status, errorCode: this.errorCode, failureClass: this.failureClass, applied: this.applied };
  }
}

/**
 * No usable answer arrived: the connection failed, timed out, was redirected, or the answer was not the lab's.
 * The request MAY have been executed. `outcome` is always "unknown" and nothing in the message says otherwise.
 */
export class AclTransportError extends AclSdkError {
  readonly outcome = "unknown" as const;
  readonly reason: TransportReason;
  readonly requestSent: boolean;
  constructor(reason: TransportReason, requestSent: boolean) {
    super(reason, `No usable answer (${reason}). The request may or may not have been processed.`);
    this.reason = reason;
    this.requestSent = requestSent;
  }
}

/** What happened to the run slot after a claim the lab confirmed but the SDK could not use. */
export type ClaimCleanup = {
  attempted: boolean;
  /** closed: the lab closed it. already_closed: the lab said it was not open. failed: the lab refused. unknown: no usable answer. not_possible: identifiers missing, nothing was sent. */
  result: "closed" | "already_closed" | "failed" | "unknown" | "not_possible";
  detail?: string;
};

/**
 * The lab answered the claim (201) and a run slot is issued, but the work item cannot be used. This is NOT an unknown outcome: the claim
 * is confirmed. The SDK tried to abort the slot when it had the identifiers; `cleanup` says exactly what came of it. When `cleanup.result`
 * is anything other than "closed" or "already_closed", the slot may still be open at the lab until it expires (limitation L-04).
 */
export class AclClaimError extends AclSdkError {
  readonly claimConfirmed = true as const;
  readonly reason: string;
  readonly cleanup: ClaimCleanup;
  constructor(reason: string, cleanup: ClaimCleanup) {
    const closed = cleanup.result === "closed" || cleanup.result === "already_closed";
    super(
      "unusable_work_item",
      `The lab confirmed the claim but the work item cannot be used (${reason}). ` +
        (closed ? "The run was aborted and the slot is closed." : cleanup.result === "not_possible" ? "The run could NOT be aborted (no usable identifiers); it stays open at the lab until it expires." : `The abort did not complete (${cleanup.result}); the run may still be open at the lab until it expires.`),
    );
    this.reason = reason;
    this.cleanup = cleanup;
  }
  override toJSON(): Record<string, unknown> {
    return { name: this.name, code: this.code, message: this.message, claimConfirmed: true, reason: this.reason, cleanup: this.cleanup };
  }
}
