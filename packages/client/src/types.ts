/** Wire types from SEP-0000, as a client sees them. */

export type Kind = "bug" | "friction" | "missing_capability" | "feature_request";

export type Status =
  | "received"
  | "needs_info"
  | "triaged"
  | "planned"
  | "building"
  | "shipped"
  | "declined"
  | "duplicate"
  | "withdrawn";

export const TERMINAL_STATUSES: readonly Status[] = ["shipped", "declined", "duplicate", "withdrawn"];

export interface Target {
  type: "tool" | "resource" | "prompt" | "server" | "extension";
  /** The tool, resource, or prompt name, or for type extension the extension identifier. */
  name?: string;
  /** For type extension only: spec, server-sdk, or client-sdk for this extension. */
  component?: string;
}

export interface AcceptanceTest {
  description?: string;
  call: { method: "tools/call" | "resources/read" | "prompts/get"; params?: Record<string, unknown> };
  expect?: {
    isError?: boolean;
    structuredContentSchema?: Record<string, unknown>;
    textContains?: string[];
  };
}

/** changeRequests/submit params. idempotencyKey is optional here: the client makes one. */
export interface SubmitParams {
  kind: Kind;
  title: string;
  description: string;
  target?: Target;
  context?: {
    goal?: string;
    workaround?: string;
    cause?: string;
    attempts?: Record<string, unknown>[];
  };
  failureMode?: string;
  impact?: {
    blocked?: boolean;
    frequency?: "once" | "recurring";
    severity?: "low" | "medium" | "high";
    detectability?: "immediate" | "eventual" | "hidden";
  };
  acceptanceTests?: AcceptanceTest[];
  idempotencyKey?: string;
  [key: string]: unknown;
}

export interface SubmitResult {
  requestId: string;
  status: Status;
  duplicateOf: string | null;
  demand: number;
  ticket?: string;
  /** True when the idempotencyKey was used before: the status is the first one, so read the current one with get. */
  replayed?: boolean;
}

export interface Resolution {
  availability: "requester" | "all";
  changed?: Target[];
  changelogUri?: string;
  workaroundObsolete?: boolean;
  tests?: { index: number; outcome: "pass" | "fail" | "not_evaluated" }[];
}

export interface StatusObject {
  requestId: string;
  status: Status;
  updatedAt: string;
  demand: number;
  title?: string;
  message?: string;
  resolution?: Resolution;
  duplicateOf?: string;
  /** A duplicate only: where the request it was merged into stands now, with none of its content. */
  original?: { status: Status; updatedAt: string; resolution?: Resolution; version?: string };
  version?: string;
  /** What was filed: get always carries these, list only while shipped and not yet confirmed. */
  description?: string;
  target?: Target;
  acceptanceTests?: AcceptanceTest[];
  /** get only: the failure mode and impact that were filed, and when each stage was reached. */
  failureMode?: string;
  impact?: Record<string, unknown>;
  stages?: Record<string, string>;
  confirmation?: {
    outcome: "pass" | "fail";
    confirmedAt: string;
    adopted?: boolean;
    evidence?: Evidence;
    initiatedBy?: InitiatedBy;
    testedVersion?: string;
  };
  [key: string]: unknown;
}

/** The server settings object from SEP section 1. */
export interface ServerSettings {
  kinds: Kind[];
  acceptanceTests?: boolean;
  events?: boolean;
  anonymous?: boolean;
  policyUri?: string;
  changelogUri?: string;
  changes?: boolean;
  /** The revision of the extension the server implements, such as "2026.12.03". Absent on servers older than that revision. */
  specVersion?: string;
}

/** A per-test result. not_evaluated: the test could not or was not allowed to run. */
export type TestOutcome = "pass" | "fail" | "not_evaluated";

/**
 * What a confirmation rests on (SEP section 11). replay: the acceptance test was re-run.
 * observed: the requester saw the behavior in normal use. judgment: the requester's own call.
 */
export type Evidence = "replay" | "observed" | "judgment";

/**
 * What started a check (SEP section 11): the user asked, a scheduled verification job ran
 * it, the requester met it in ordinary use, or an agent acted on the reminder itself.
 */
export type InitiatedBy = "user" | "schedule" | "use" | "notice";

export interface ConfirmParams {
  requestId: string;
  outcome: "pass" | "fail";
  /** What the outcome rests on. */
  evidence?: Evidence;
  /** What started the check. */
  initiatedBy?: InitiatedBy;
  /** The server version the requester checked, from serverInfo. */
  testedVersion?: string;
  tests?: { index: number; outcome: TestOutcome }[];
  note?: string;
  adopted?: boolean;
  [key: string]: unknown;
}

/** One entry of the changes feed (SEP section 12). */
export interface ChangeEntry {
  version: string;
  publishedAt: string;
  type: "added" | "changed" | "deprecated" | "removed" | "fixed";
  breaking: boolean;
  summary: string;
  changed?: Target[];
  changelogUri?: string;
  removeAfter?: string;
  /** The caller's own requests this change resolved. */
  changeRequestIds?: string[];
  [key: string]: unknown;
}

/** changeRequests/changes params. Pass sinceVersion or since, not both. */
export interface ChangesQuery {
  sinceVersion?: string;
  since?: string;
  cursor?: string;
  limit?: number;
  /** A position an earlier read returned: only entries published after it (SEP 2026.12.17). Not with sinceVersion or since. */
  after?: string;
}

/** changeRequests/changes result. */
export interface ChangesPage {
  currentVersion: string;
  changes: ChangeEntry[];
  nextCursor?: string;
  /** On the last page of a read without sinceVersion or since: pass it back as after to read only what came later. */
  position?: string;
}

/** The server's figures from changeRequests/scorecard (SEP section 13). Counts only. */
export interface ServerScorecard {
  asOf: string;
  requests: number;
  principals: number;
  byStatus: Partial<Record<Status, number>>;
  shipped: number;
  medianHoursToLive: number | null;
  confirmations: {
    pass: number;
    fail: number;
    unconfirmed: number;
    ineligible: number;
    principals: number;
    /** Confirmed requests by the evidence of their latest confirmation. */
    byEvidence: Record<Evidence | "unspecified", number>;
    /** Median and oldest whole days since going live of eligible requests still unconfirmed. */
    unconfirmedDays?: { median: number | null; oldest: number | null };
    /** pass and fail by who controls the requester relative to the server. */
    byRelationship?: Record<"operator_controlled" | "independently_controlled" | "unknown", { pass: number; fail: number }>;
    /** Confirmed requests by what started the latest check. */
    byInitiator?: Record<InitiatedBy | "unspecified", number>;
  };
  adopted: number;
  /** Requests and shipped requests by target type, or unspecified. Absent on older servers. */
  byTarget?: Partial<
    Record<Target["type"] | "unspecified", { requests: number; shipped: number; relayed?: number; relayedShipped?: number }>
  >;
  /** Requests the server passed on to an extension's maintainers, also counted on their scorecard. */
  relayed?: number;
  /** Those of the relayed requests that shipped. */
  relayedShipped?: number;
}
