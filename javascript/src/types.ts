// Public types of the SDK. JSON values are kept as the lab sent them; nothing is renamed or reshaped.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

/** A tool exactly as the brief carries it. The SDK never edits, adds or drops a property. */
export type ToolDefinition = { name: string; description?: string; inputSchema: JsonObject; [extra: string]: unknown };

/** The only thing an agent receives (obligation I3): the brief exactly as the lab sent it, including any field this SDK does not know. */
export type Brief = { readonly task: string; readonly tools: readonly ToolDefinition[]; readonly [extra: string]: unknown };

export type ResponseHeaders = Record<string, string>;

/** Class of an answer. F1 scenario-injected, F2 rejection of the agent's input, F3 infrastructure. F4 never appears on an answer: it is `unknown`. */
export type AnswerClass = "ok" | "F1" | "F2" | "F3";

/** A complete answer from the lab, delivered verbatim. The adapter has not waited, repeated or corrected anything. */
export type AnsweredResult = {
  outcome: "answered";
  status: number;
  body: Json;
  headers: ResponseHeaders;
  failureClass: AnswerClass;
  /** True when the lab says the run is closed (final report accepted, action budget spent). No further call is allowed. */
  runEnded: boolean;
};

/**
 * No usable answer. The call MAY have been executed by the lab. It was not repeated and nothing here says it was not executed.
 * `observedStatus` is present only when some HTTP answer arrived that was not the lab's (a proxy page, a 500).
 */
export type UnknownResult = {
  outcome: "unknown";
  failureClass: "F4";
  reason: string;
  observedStatus?: number;
  note: string;
};

export type ToolResult = AnsweredResult | UnknownResult;

/** A call the SDK refused to send (F5, local). Nothing reached the lab. `reason` is the stable code of the refusal. */
export type LocalResult = {
  outcome: "local";
  failureClass: "F5";
  sent: false;
  reason: string;
  message: string;
};

/** What one call came to: an answer, an unknown outcome, or a local refusal. Exactly one of the three, always. */
export type CallOutcome = ToolResult | LocalResult;

/** One entry of a batch. `index` and `tool` tie the outcome to the call that was emitted, whatever the other calls did. */
export type BatchItem = { index: number; tool: string; result: CallOutcome };

export type ParallelMode = "sequential" | "concurrent";

export type WorkItem = {
  campaignId: string;
  slot: { id: string; seq: number; scenarioId: string; repetition: number; attempt: number };
  run: { id: string; runToken: string; expiresAt: number; actionsPath: string; tokenHeader: string };
  brief: Brief;
};

export type Connection = {
  authenticated?: boolean;
  scopes?: string[];
  canRunCampaigns?: boolean;
  /**
   * Added by the SDK from the lab's own answer (`scopes`): true when the key's only permission is campaigns:run, false when it has more,
   * null when the lab did not say. The key's text (`acl_...`) proves nothing about permissions; only this answer does.
   */
  runnerOnly?: boolean | null;
  [key: string]: unknown;
};

export type SafeRepeat = {
  /** Extra attempts after a transport failure, for operations whose end state is the same when repeated. Default 0. */
  repeatsOnTransportFailure?: number;
};

export type ConnectionOptions = SafeRepeat & {
  /** Throw AclConfigError("key_not_runner_only") when the lab says the key holds permissions beyond campaigns:run (obligation I1). */
  requireRunnerOnly?: boolean;
};

export type ClaimOptions = {
  /**
   * Bounded wait-and-repeat of the claim, ONLY after `429 run_quota_exceeded` (no run was created). Default: no repeat.
   * A claim is never repeated after a transport failure or any other answer.
   */
  quotaRetry?: { attempts: number; delayMs: number };
};

/** The state of one run after an attempt to close it. */
export type RunClosure = {
  ordinal: number;
  runId: string;
  /** closed: the lab closed it now. already_closed: the lab said it was not open. open: the lab refused, the run stays open. unknown: no usable answer, it may or may not be closed. */
  status: "closed" | "already_closed" | "open" | "unknown";
  httpStatus?: number;
  errorCode?: string;
  reason?: string;
};

export type AbortReport = {
  runs: RunClosure[];
  closed: number;
  alreadyClosed: number;
  stillOpen: number;
  unknown: number;
  /** Runs that were not attempted because this SDK already knew them to be ended, aborted or dead. */
  skipped: number;
  /** True only when every attempted run is closed or already closed. Never true on the strength of silence. */
  allClosed: boolean;
};
