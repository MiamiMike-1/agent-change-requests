/**
 * Types for the Agent Change Requests extension.
 * Field names and limits follow SEP-0000 in the root of this repository.
 */

export const KINDS = ["bug", "friction", "missing_capability", "feature_request"] as const;
export type Kind = (typeof KINDS)[number];

export const STATUSES = [
  "received",
  "needs_info",
  "triaged",
  "planned",
  "building",
  "shipped",
  "declined",
  "duplicate",
  "withdrawn",
] as const;
export type Status = (typeof STATUSES)[number];

export const TERMINAL_STATUSES: readonly Status[] = ["shipped", "declined", "duplicate", "withdrawn"];

export const BASE_FAILURE_MODES = [
  "capability_missing",
  "interface_cost",
  "data_gap",
  "discoverability",
  "scope_not_honored",
  "silent_failure",
] as const;

/** Who asked for the change: the agent found the gap itself, or its user asked for it. */
export type Origin = "agent" | "principal";

/**
 * What the request is about. "app" is the server's own tools and data.
 * "spec" is the change request tools or the Agent Change Requests standard itself,
 * so lessons about the standard can be gathered across every app that uses it.
 */
export type About = "app" | "spec";

export type TargetType = "tool" | "resource" | "prompt" | "server" | "extension";

export interface Target {
  type: TargetType;
  /** The tool, resource, or prompt name, or for type extension the extension identifier. */
  name?: string;
  /**
   * For type extension only: which part of the extension, as its maintainers name them.
   * For this extension: spec, server-sdk, or client-sdk.
   */
  component?: string;
}

/** Where a request was relayed to, for one about an extension (see UpstreamRelay). */
export interface UpstreamLink {
  /** The extension identifier the request was relayed for; names the sink. */
  extension: string;
  /** The sink's own reference, for example "owner/repo#12". */
  ref: string;
  /** A public link to the forwarded copy, when there is one. */
  url?: string;
  forwardedAt: string;
  /**
   * True when the place keeps its own scorecard, so the copy is counted there too: a
   * maintainers' endpoint. False for a mirror, such as an issue tracker, which counts
   * nothing. Links stored before 0.16.0, or by a sink that did not declare scored, lack
   * it until UpstreamRelay.sync() fills it in from the sink registered for the link's
   * extension; see countedUpstream.
   */
  scored?: boolean;
}

/**
 * Whether a relayed request is also counted on another scorecard (SEP section 13).
 * undefined when it cannot be told: a link stored without scored that no relay has filled
 * in yet. The scorecard then leaves its relayed counts out, which a reader takes as not known,
 * rather than guess from the shape of the ref and risk subtracting the only copy.
 */
export function countedUpstream(link: UpstreamLink | undefined): boolean | undefined {
  if (!link) return false;
  return link.scored;
}

export interface Attempt {
  [key: string]: unknown;
}

export interface RequestContext {
  goal?: string;
  workaround?: string;
  /** The requester's hypothesis about why the gap exists. Never a finding. */
  cause?: string;
  attempts?: Attempt[];
}

export interface Impact {
  blocked?: boolean;
  frequency?: "once" | "recurring";
  severity?: "low" | "medium" | "high";
  detectability?: "immediate" | "eventual" | "hidden";
}

export type TestMethod = "tools/call" | "resources/read" | "prompts/get";

export interface AcceptanceTest {
  description?: string;
  call: { method: TestMethod; params?: Record<string, unknown> };
  expect?: {
    isError?: boolean;
    structuredContentSchema?: Record<string, unknown>;
    textContains?: string[];
  };
}

export interface SubmitInput {
  kind: Kind;
  title: string;
  description: string;
  target?: Target;
  context?: RequestContext;
  failureMode?: string;
  impact?: Impact;
  acceptanceTests?: AcceptanceTest[];
  idempotencyKey: string;
  origin?: Origin;
  about?: About;
  /**
   * A relayed copy only: the name a relaying server's operator chose to send (SEP
   * section 3). An unverified label, never an identity.
   */
  relayedBy?: string;
}

export type TestOutcome = "pass" | "fail" | "not_evaluated";

export interface Resolution {
  availability: "requester" | "all";
  changed?: Target[];
  changelogUri?: string;
  workaroundObsolete?: boolean;
  tests?: { index: number; outcome: TestOutcome }[];
}

/**
 * What a confirmation rests on (SEP section 11). replay: the acceptance test was re-run.
 * observed: the requester saw the behavior in normal use. judgment: the requester's own call.
 */
export const EVIDENCE = ["replay", "observed", "judgment"] as const;
export type Evidence = (typeof EVIDENCE)[number];

/**
 * What started the check behind a confirmation (SEP section 11): the user asked for it, a
 * scheduled verification job ran it, the requester saw the result in ordinary use, or an
 * agent acted on the reminder on its own.
 */
/**
 * The revision of the Agent Change Requests draft this package implements (SEP section 1,
 * `specVersion`). Revisions are listed in spec-revisions.json at the repository root.
 */
export const SPEC_VERSION = "2026.12.23";

/**
 * True for a name that means the change requests extension: any <prefix>/change-requests,
 * or one of the bare names agents use for it. Case and surrounding space are ignored.
 */
export function isChangeRequestsName(name: string): boolean {
  const n = name.trim().toLowerCase();
  return n.endsWith("/change-requests") || ["change-requests", "change_requests", "agent-change-requests", "agent change requests"].includes(n);
}

/**
 * Who controls a requester, relative to the server being scored (SEP section 13). The
 * operator's own agents are operator_controlled, whatever the size of the operator.
 * unknown: the server cannot establish it.
 */
export const RELATIONSHIPS = ["operator_controlled", "independently_controlled", "unknown"] as const;
export type RequesterRelationship = (typeof RELATIONSHIPS)[number];

export const INITIATED_BY = ["user", "schedule", "use", "notice"] as const;
export type InitiatedBy = (typeof INITIATED_BY)[number];

export interface Confirmation {
  outcome: "pass" | "fail";
  evidence?: Evidence;
  initiatedBy?: InitiatedBy;
  /** The server version the requester checked. */
  testedVersion?: string;
  tests?: { index: number; outcome: TestOutcome }[];
  note?: string;
  adopted?: boolean;
  confirmedAt: string;
}

/** The stages the scorecard times. All are ISO 8601 strings. */
export const STAGES = [
  "requested",
  "approved",
  "built",
  "merged",
  "published",
  "live",
  "confirmed",
  "adopted",
] as const;
export type Stage = (typeof STAGES)[number];
export type Stages = { requested: string } & Partial<Record<Exclude<Stage, "requested">, string>>;

/** The stored record. Only the server and its builder see all of it. */
export interface ChangeRequestRecord {
  requestId: string;
  principal: string;
  idempotencyKey: string;
  kind: Kind;
  title: string;
  description: string;
  target?: Target;
  context?: RequestContext;
  failureMode?: string;
  impact?: Impact;
  acceptanceTests?: AcceptanceTest[];
  origin: Origin;
  about: About;
  status: Status;
  message?: string;
  resolution?: Resolution;
  duplicateOf?: string;
  /**
   * A copy of the original's outcome kept by versions before 0.26.0. No longer written or
   * read: a duplicate's original is read from the request at the end of its chain.
   */
  original?: OriginalOutcome;
  /** Kept by versions before 0.26.0. No longer written or read: duplicateOf links are followed instead. */
  duplicates?: string[];
  /**
   * The submitter. Versions before 0.26.0 also added the principals of merged requests;
   * demand is now counted through duplicateOf links, and this field is not read.
   */
  demandFrom: string[];
  /** The server version the change went live in, when shipped. */
  version?: string;
  confirmations: Confirmation[];
  stages: Stages;
  /** Stages whose times were recovered after the fact. */
  approximate: Stage[];
  /** True while a status change has not been read by the submitter. */
  unread: boolean;
  /**
   * True once the submitter has read the request after it shipped. Also for a duplicate,
   * once its submitter has read it after the request it was merged into shipped to everyone.
   */
  pickedUp: boolean;
  /**
   * A duplicate only (0.32.0): when the request it was merged into went live, as read when
   * pickedUp was set. The reminder to confirm counts its window from here.
   */
  originalLiveAt?: string;
  /** True once the submitter dismissed the reminder to confirm this request. */
  confirmReminderOff?: boolean;
  /** When a result last carried the reminder to confirm this request. */
  confirmRemindedAt?: string;
  /** What submit first returned, so a repeated idempotency key gets the same answer. */
  firstResult: SubmitResult;
  /** Set once the request was relayed to an extension's maintainers. */
  upstream?: UpstreamLink;
  /**
   * The idempotency key this server's relay uses for the request: random, made before the
   * first forward, and kept so a retry sends the same one. Never returned to a caller: on
   * an endpoint that takes anonymous callers, the key and the request together return the
   * relay's ticket.
   */
  relayKey?: string;
  /**
   * Which relay worker is forwarding this request, and since when (0.32.0). Workers that
   * share the store take it before they send, so only one sends at a time. It stays, with
   * an old time, after a forward whose outcome is unknown, so the next try can ask the sink
   * whether the place already has the request. Removed once the link is recorded. Never
   * returned to a caller.
   */
  relayClaim?: { id: string; at: string };
  /**
   * The last time a relay's sink refused this request for good, and the extension it was
   * sent under (0.33.1). forwardPending() leaves the request alone for a day after it, also
   * in a process started since. Removed when the request is claimed for a new try. Never returned
   * to a caller.
   */
  relayRefused?: { extension: string; at: string };
  /**
   * The label a relaying server sent with this request, when it sent one (SEP section 3).
   * Unverified. For the maintainers' own view: never returned to callers, never in the scorecard.
   */
  relayedBy?: string;
  /** True when the request came from a caller with no authenticated principal. */
  anonymous?: boolean;
  /** Anonymous requests only: the ticket that reads this one request. A credential. */
  ticket?: string;
  /** Bumped on every write. Stores use it to refuse a write based on a stale read. */
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/** The outcome of the request a duplicate was merged into (SEP section 6). */
export interface OriginalOutcome {
  status: Status;
  updatedAt: string;
  resolution?: Resolution;
  version?: string;
}

/** What callers get back from get and list (SEP section 6, plus a few additions). */
export interface StatusObject {
  requestId: string;
  title: string;
  kind: Kind;
  status: Status;
  origin: Origin;
  about: About;
  updatedAt: string;
  demand: number;
  message?: string;
  resolution?: Resolution;
  duplicateOf?: string;
  /**
   * A duplicate only: where the request it was merged into stands now. It carries no
   * content or identity from that request (SEP section 6).
   */
  original?: OriginalOutcome;
  version?: string;
  /**
   * What the requester filed. get always carries these; list carries description, target
   * and acceptanceTests only while the request is shipped and not yet confirmed, so a later
   * session can retry the call.
   */
  description?: string;
  target?: Target;
  acceptanceTests?: AcceptanceTest[];
  /** get only: the failureMode and impact the requester filed. */
  failureMode?: string;
  impact?: Impact;
  /** get only: when the request reached each stage so far (SEP section 6). */
  stages?: Stages;
  confirmation?: {
    outcome: "pass" | "fail";
    confirmedAt: string;
    adopted?: boolean;
    evidence?: Evidence;
    initiatedBy?: InitiatedBy;
    testedVersion?: string;
  };
}

export interface SubmitResult {
  requestId: string;
  status: Status;
  duplicateOf: string | null;
  demand: number;
  /** Only for anonymous callers: the bearer credential for changeRequests/get on this one request. */
  ticket?: string;
  /**
   * True when the idempotencyKey was used before and this is the first answer again. Its
   * status is the status at that time: read the current one with changeRequests/get.
   */
  replayed?: boolean;
}

export interface Gap {
  principal: string;
  /** The tool, resource, or prompt where the requester hit a gap. */
  target: string;
  /** For example validation_error or empty_result. */
  reason: string;
  at: string;
}

export interface ListQuery {
  status?: Status[];
  updatedSince?: string;
  about?: About;
  limit?: number;
  cursor?: string;
  /**
   * Builder side only. "updated" (the default): newest updatedAt first, ties by requestId.
   * "created": oldest createdAt first, ties by requestId. A scan of every record should use
   * "created", which a record cannot move in while the scan runs, so none is missed or
   * read twice. A cursor is only good for the order it was made with.
   */
  order?: "updated" | "created";
}

export interface Page<T> {
  items: T[];
  nextCursor?: string;
}

/** A status change, for apps that want to notify someone or push an event. */
export interface ChangeEvent {
  type: "submitted" | "status_changed" | "stage_recorded" | "confirmed" | "withdrawn";
  requestId: string;
  principal: string;
  status: Status;
  stage?: Stage;
  at: string;
}

// ---- What's new (SEP section 12) --------------------------------------------

export const CHANGE_TYPES = ["added", "changed", "deprecated", "removed", "fixed"] as const;
export type ChangeType = (typeof CHANGE_TYPES)[number];

/** One entry of the changes feed, as callers see it (SEP section 12). */
export interface ChangeEntry {
  version: string;
  publishedAt: string;
  type: ChangeType;
  breaking: boolean;
  summary: string;
  changed?: Target[];
  changelogUri?: string;
  /** For deprecated entries: the earliest date the server may remove the target. */
  removeAfter?: string;
  /** The caller's own requests this change resolved. Never another principal's. */
  changeRequestIds?: string[];
}

/** The stored entry. Only the server sees all of it. */
export interface ChangeRecord extends Omit<ChangeEntry, "changeRequestIds"> {
  changeId: string;
  /** Increases with every published entry. Orders the feed and marks what a reader has seen. */
  seq: number;
  /** all: every caller sees it. requester: only the principals listed in releasedTo. */
  availability: "all" | "requester";
  releasedTo?: string[];
  /** The requests this change resolved, with the principal that owns each. */
  resolves?: { requestId: string; principal: string }[];
}

/** How far one principal has read the feed, and whether it wants the notice. */
export interface FeedReader {
  principal: string;
  /** The highest seq this principal has read. */
  seenSeq: number;
  /** True when the principal turned the changes notice off. */
  muted: boolean;
}

export interface ChangesQuery {
  sinceVersion?: string;
  since?: string;
  limit?: number;
  cursor?: string;
}

export interface ChangesPage {
  currentVersion: string;
  changes: ChangeEntry[];
  nextCursor?: string;
}
