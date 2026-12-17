/**
 * Client support for the Agent Change Requests extension, on top of Client from
 * @modelcontextprotocol/sdk.
 *
 * - Advertises the extension, only with consent and never from an ephemeral session.
 * - Gives the model one submission tool whose description the client writes.
 * - Redacts every model-written field, applies a daily cap, skips exact retries, and
 *   points out open requests about the same target instead of silently skipping them.
 * - Reads the inbox when a response carries an update count, and records what shipped.
 * - Re-runs its own acceptance tests, only when consent and the host's policy allow
 *   each call, and confirms the result with the kind of evidence it is.
 */
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { ClientCapabilities } from "@modelcontextprotocol/sdk/types.js";
import { ResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { AcceptanceTestError, runAcceptanceTest } from "./acceptance.js";
import { CHANGES_NOTICE_LINE, UNCONFIRMED_NOTICE_LINE, UPDATE_NOTICE_LINE, noticeIn, withoutNotices } from "./changes.js";
import { discoverSettings, knownSettings } from "./discover.js";
import { LedgerError, LedgerLockTimeout } from "./json-file.js";
import { MemoryLedger, type Ledger, type LedgerData, type LedgerEntry } from "./ledger.js";
import { redactSubmission, type RedactOptions, type RedactionFinding } from "./redact.js";
import {
  TERMINAL_STATUSES,
  type AcceptanceTest,
  type ConfirmParams,
  type InitiatedBy,
  type ServerScorecard,
  type ServerSettings,
  type Status,
  type StatusObject,
  type TestOutcome,
  type SubmitParams,
  type SubmitResult,
} from "./types.js";

export const CLIENT_CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";

export interface ConsentOptions {
  /** True only when the user or operator turned the extension on for this server. */
  consent: boolean | (() => boolean);
  /** An ephemeral or incognito session. Nothing overrides it: no advertising, no submissions. */
  ephemeral?: boolean;
}

export interface ChangeRequestsClientOptions extends ConsentOptions {
  /** The identifier the server advertises, e.g. "com.example/change-requests". */
  extensionId: string;
  /** A name for the server in the tool description the model sees. */
  serverName?: string;
  /** Most submissions to this server per UTC day. Default 5. */
  dailyCap?: number;
  redaction?: RedactOptions;
  /**
   * Called before each submission with the redacted request and where redaction fired.
   * Return false to cancel, or a revised request. Use it to let the user review.
   * Called on every submission when reviewAll is true, otherwise only when a rule fired.
   */
  review?: (draft: SubmitParams, findings: RedactionFinding[]) => boolean | SubmitParams | Promise<boolean | SubmitParams>;
  reviewAll?: boolean;
  /** Where requests are remembered between sessions. Default: in memory. */
  ledger?: Ledger;
  /**
   * Called once per request this ledger holds whose workaround a shipment made obsolete,
   * from whichever read first sees it (get, list, checkInbox, checkTickets, a replayed
   * submit, a confirmation). The ledger claims the shipment before calling, so concurrent
   * readers, in this process or another sharing a FileLedger, call it once. If it throws
   * or rejects, the shipment is offered again on a later read; checkInbox and
   * checkTickets then reject with that error, other reads ignore it.
   */
  onShipped?: (status: StatusObject, entry: LedgerEntry) => void | Promise<void>;
  /**
   * Record requests found in the inbox that this ledger does not hold (filed in another
   * session, or on another machine of the same principal), so their shipments reach
   * onShipped here too. Off by default: several projects can share one principal, and so
   * one inbox. true adopts every open or unconfirmed request; pass belongsToProject to
   * keep this project's own. At most maxPerCheck (default 50) per check and maxAdopted
   * (default 500) in all are adopted; long fields are left out.
   */
  adoptFromInbox?:
    | boolean
    | { belongsToProject?: (requestId: string, status: StatusObject) => boolean; maxPerCheck?: number; maxAdopted?: number };
  /**
   * Called when the ledger fails (for a file ledger, a LedgerError) just after the server
   * has acted, so the call returns the server's answer instead of throwing; the ledger was
   * not updated. Tell the operator: the file may need its permissions fixed, or the disk
   * may be full. An error it throws, or a promise it rejects, is ignored.
   */
  onLedgerError?: (error: Error) => void;
  /** Name of the model-facing submission tool. Default file_change_request. */
  toolName?: string;
  /**
   * The inbox tool a client-built notice line names (SEP section 7). It must be a tool the
   * model can call. Default: the server's change_requests_list, used only when the server
   * lists it. Set it when the host gives the model its own inbox tool.
   */
  inboxToolName?: string;
  /**
   * The changes tool a client-built changes line names (SEP section 12). Default: the
   * server's whats_new, used only when the server lists it.
   */
  whatsNewToolName?: string;
  /**
   * Decides, before each replayed call, whether the client may make it (SEP section 11).
   * Return true to run it. Default: resources/read and prompts/get run; tools/call runs
   * only when trustReadOnlyHints is true and the server marks the tool readOnlyHint.
   * A call the policy refuses is reported not_evaluated, never pass or fail.
   */
  replayPolicy?: (test: AcceptanceTest, info: { readOnlyHint: boolean }) => boolean | Promise<boolean>;
  /**
   * True when the host trusts this server's tool annotations, so a tool it marks
   * readOnlyHint may be replayed without asking. Annotations are hints: leave this false
   * for a server you do not trust. Default false.
   */
  trustReadOnlyHints?: boolean;
  now?: () => Date;
}

/** An open request of this client's about the same target. A hint, not a verdict: it may be a different problem. */
export interface PossibleDuplicate {
  requestId: string;
  title: string;
  status: Status;
}

export type SubmitOutcome =
  | {
      submitted: true;
      result: SubmitResult;
      findings: RedactionFinding[];
      /**
       * On a replay (result.replayed) whose request could be read: where it stands now, with
       * the maintainers' message if they left one. The message is untrusted text.
       */
      current?: StatusObject;
      /**
       * Set when the server filed the request but the ledger could not record it (for a file
       * ledger, a LedgerError). result still holds the request id and, for an anonymous caller,
       * the ticket: keep it somewhere, as the ledger does not have it.
       */
      notRecorded?: Error;
    }
  /** The same request (kind, title, description, target) is already open: an exact retry. */
  | { submitted: false; reason: "already_filed"; requestId: string; status: Status }
  /** Open requests about the same target exist. Submit again with { newProblem: true } if this is a different problem. */
  | { submitted: false; reason: "possible_duplicate"; matches: PossibleDuplicate[] }
  | { submitted: false; reason: "cancelled" | "daily_cap" | "not_enabled" | "kind_unsupported" };

/** What verificationDigest() returns: counts and ids only. */
export interface VerificationDigest {
  /** Shipped requests with no confirmation. */
  pending: number;
  /** Whole days since the oldest of them last changed (normally when it shipped). */
  oldestDays: number;
  /** Of those, the ones whose shipment made the requester's workaround obsolete. */
  workaroundsToRetire: number;
  requestIds: string[];
  /** One or two plain lines for a person or a channel. */
  text: string;
}

/**
 * A ledger entry by request id. Ids come from the server, so only the map's own entries
 * count: "__proto__" or "constructor" must never reach Object.prototype.
 */
function own(requests: LedgerData["requests"], id: string): LedgerEntry | undefined {
  return typeof id === "string" && Object.hasOwn(requests, id) ? requests[id] : undefined;
}

function put(data: LedgerData, id: string, entry: LedgerEntry): void {
  Object.defineProperty(data.requests, id, { value: entry, enumerable: true, writable: true, configurable: true });
}

/** Records a status the server returned on a ledger entry. */
function record(entry: LedgerEntry, status: StatusObject): void {
  // Read again (a replay recovered its ticket, say): poll it again. False, not deleted, so
  // a file ledger's merge keeps the change.
  if (entry.unreadable) entry.unreadable = false;
  // A title recorded as the id (a replay that could not be read) takes the real one.
  if (entry.title === entry.requestId && typeof status.title === "string") entry.title = status.title;
  entry.status = status.status;
  entry.updatedAt = status.updatedAt;
  if (status.status === "duplicate") entry.originalStatus = originalOf(status);
  if (obsoletes(status)) entry.workaroundObsolete = true;
  // A verdict older than the one recorded (a delayed read) does not replace it.
  const verdict = status.confirmation;
  if (verdict && !(entry.confirmedAt && Date.parse(verdict.confirmedAt) < Date.parse(entry.confirmedAt))) {
    entry.confirmed = verdict.outcome;
    if (typeof verdict.confirmedAt === "string") entry.confirmedAt = verdict.confirmedAt;
  }
  // Details the inbox gives only once a request ships fill in what this ledger lacks.
  if (!entry.target && status.target) entry.target = status.target;
  if (!entry.acceptanceTests?.length && validTests(status.acceptanceTests) && status.acceptanceTests.length) entry.acceptanceTests = status.acceptanceTests;
}

/** A ledger entry for a request read from the server that this ledger did not have. */
function entryFrom(status: StatusObject): LedgerEntry {
  const entry: LedgerEntry = {
    requestId: status.requestId,
    title: typeof status.title === "string" ? status.title : status.requestId,
    status: status.status,
    // When it was filed, if the server says; else the last change is the best known.
    submittedAt: status.stages?.["requested"] ?? status.updatedAt,
    updatedAt: status.updatedAt,
  };
  if (status.target) entry.target = status.target;
  if (validTests(status.acceptanceTests)) entry.acceptanceTests = status.acceptanceTests;
  // observe() records the rest (verdict, workaroundObsolete), so it can tell what is new.
  return entry;
}

/** Most characters of a field an adopted entry copies from the server. */
const ADOPT_FIELD_MAX = 4_000;

/** An entry for an inbox request this ledger did not hold, with long fields left out. */
function adoptedEntry(status: StatusObject): LedgerEntry {
  const entry = entryFrom(status);
  entry.adopted = true;
  limitAdopted(entry);
  return entry;
}

/** Keeps an adopted entry's copied fields short, when it is made and after every read. */
function limitAdopted(entry: LedgerEntry): void {
  if (entry.title.length > 200) entry.title = `${entry.title.slice(0, 199)}…`;
  if (entry.target && JSON.stringify(entry.target).length > ADOPT_FIELD_MAX) delete entry.target;
  if (entry.acceptanceTests && JSON.stringify(entry.acceptanceTests).length > ADOPT_FIELD_MAX * 4) delete entry.acceptanceTests;
}

/** An adopted entry still in use: open, or shipped and not yet verified. Only these count toward maxAdopted. */
const liveAdoption = (entry: LedgerEntry) =>
  entry.adopted === true && entry.confirmed === undefined && (OPEN_STATUSES.has(entry.status) || entry.workaroundObsolete === true);

/**
 * A delayed read is not recorded: an open status no newer than the final one recorded
 * (equal too, for a server with whole-second times). Only a final status is compared: an
 * open entry's time may be this client's own clock, from when it filed.
 */
function stale(entry: LedgerEntry, status: StatusObject): boolean {
  if (!TERMINAL_STATUSES.includes(entry.status) || TERMINAL_STATUSES.includes(status.status)) return false;
  const was = Date.parse(entry.updatedAt);
  const now = Date.parse(status.updatedAt);
  return !Number.isNaN(was) && !Number.isNaN(now) && now <= was;
}

/** Whether onShipped has had this entry's shipment (a 0.7.8 ledger marked it obsolete when it did). */
const reported = (entry: LedgerEntry) => entry.shipReported === true || (entry.workaroundObsolete === true && entry.shipReported === undefined);

/** Adoptions made so far in one checkInbox, across its pages. */
interface AdoptBudget {
  adopted: number;
}

/** How long a session's claim on reporting a shipment holds before another may take it over. */
const CLAIM_MS = 10 * 60_000;

/** One shipment observe() claimed for onShipped. */
interface Claim {
  status: StatusObject;
  entry: LedgerEntry;
  /** Claimed in this process only, because the ledger could not be written. */
  local?: true;
}

/** Whether a ledger failure was another session holding the lock, not a ledger that cannot be written. */
function lockContention(error: unknown): boolean {
  return error instanceof LedgerLockTimeout || (error instanceof LedgerError && error.cause instanceof LedgerLockTimeout);
}

/** Whether another session's claim on a shipment still holds (a claim dated far ahead, by a fast clock, does not). */
function claimHeld(entry: LedgerEntry, now: number): boolean {
  if (entry.shipReported !== false || !entry.shipClaimedAt) return false;
  const at = Date.parse(entry.shipClaimedAt);
  return !Number.isNaN(at) && now - at < CLAIM_MS && at - now < CLAIM_MS;
}

export interface InboxCheck {
  /** Requests whose status changed since the last check. */
  updated: StatusObject[];
  /**
   * Of those, the ones that shipped with workaroundObsolete true. A duplicate counts when
   * the original it was merged into shipped that way for everyone; its status is then
   * "duplicate", with the resolution under original.
   */
  shipped: StatusObject[];
  /** checkTickets only: requests that could not be read this time. The others were still read. */
  failed?: { requestId: string; error: Error }[];
  /** checkInbox only: true when paging stopped early (100 pages, or the server repeated a cursor). */
  incomplete?: true;
}

/**
 * Whether a request shipped with its workaround obsolete: by its own resolution, or for a
 * duplicate by the resolution of the original it was merged into.
 */
export function workaroundObsolete(status: StatusObject): boolean {
  if (status.status === "shipped") return status.resolution?.workaroundObsolete === true;
  // A fix available only to the original's requester is not one this requester can use.
  const original = status.original;
  return (
    status.status === "duplicate" &&
    original?.status === "shipped" &&
    original.resolution?.availability !== "requester" &&
    original.resolution?.workaroundObsolete === true
  );
}

const obsoletes = workaroundObsolete;

/** The SEP revision that added markSeen: false to list and get. */
const PEEK_REVISION = "2026.12.13";

/** Compares two SEP revisions (YYYY.MM.DD with an optional .N), part by part as numbers. */
function compareRevisions(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Statuses a request can still move on from; a declined or withdrawn one is never adopted. */
const OPEN_STATUSES: ReadonlySet<string> = new Set(["received", "needs_info", "triaged", "planned", "building"] satisfies Status[]);

const STATUSES: readonly string[] = ["received", "needs_info", "triaged", "planned", "building", "shipped", "declined", "duplicate", "withdrawn"] satisfies Status[];

/** Acceptance tests as the server should send them; anything else is not kept or run. */
function validTests(tests: unknown): tests is AcceptanceTest[] {
  return Array.isArray(tests) && tests.every(validTest);
}

const TEST_METHODS: readonly string[] = ["tools/call", "resources/read", "prompts/get"];
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** One acceptance test in the SEP's shape: a supported call, and an expect the runner can read. */
function validTest(test: unknown): boolean {
  if (!isObject(test) || !isObject(test["call"])) return false;
  const call = test["call"];
  if (typeof call["method"] !== "string" || !TEST_METHODS.includes(call["method"])) return false;
  if (call["params"] !== undefined && !isObject(call["params"])) return false;
  const expect = test["expect"];
  if (expect === undefined) return true;
  if (!isObject(expect)) return false;
  if (expect["isError"] !== undefined && typeof expect["isError"] !== "boolean") return false;
  if (expect["structuredContentSchema"] !== undefined && !isObject(expect["structuredContentSchema"])) return false;
  const text = expect["textContains"];
  return text === undefined || (Array.isArray(text) && text.every((t) => typeof t === "string"));
}

/** A ticket the server returned, if it is one. */
const ticketOf = (result: { ticket?: unknown }): string | undefined =>
  typeof result.ticket === "string" && result.ticket.length > 0 ? result.ticket : undefined;

/** The SEP section 10 reason on a server's error, if it gave one. */
function reasonOf(error: unknown): string | undefined {
  const data = (error as { data?: unknown } | null)?.data;
  return data && typeof data === "object" ? ((data as { reason?: unknown }).reason as string | undefined) : undefined;
}

/** A server answer this client cannot use for one request (wrong id, unknown shape). */
class InvalidAnswerError extends Error {}

/** Server reasons that concern one request only; any other failure concerns the whole run. */
// rate_limited here is a confirmation limit on one request's ticket; a reason this client
// does not know stops the run.
const REQUEST_REASONS: readonly string[] = ["rate_limited", "not_found", "invalid_params", "not_shipped", "terminal_status", "tests_unsupported", "invalid_transition", "kind_unsupported"];

/** Whether an error refuses one request (so a run goes on), rather than the session or the transport. */
function isRequestRefusal(error: unknown): boolean {
  if (error instanceof InvalidAnswerError) return true;
  const reason = reasonOf(error);
  return reason !== undefined && REQUEST_REASONS.includes(reason);
}

/** retestAndConfirm on a request that has not shipped: no test runs. Refuses that one request. */
class NotShippedError extends Error {
  /** The status object read, so a maintainer's message on it is not lost. */
  readonly data: { reason: "not_shipped"; status: StatusObject };
  constructor(status: StatusObject) {
    // The maintainers' words stay out of the message, which hosts log or show a model:
    // they are untrusted text, kept in data.status.
    super(notShippedText(status) + (typeof status.message === "string" && status.message.trim() !== "" ? " The maintainers left a message; see data.status." : ""));
    this.data = { reason: "not_shipped", status };
  }
}

function notShippedText(status: StatusObject): string {
  return (
      status.status === "duplicate" && status.original?.status === "shipped"
        ? `${status.requestId} is a duplicate of a request whose fix reached only that request's requester, so no acceptance test ran. If you filed that request too, check it instead.`
        : status.status === "duplicate" && status.original && !["declined", "withdrawn", "duplicate"].includes(status.original.status)
          ? `${status.requestId} is a duplicate of a request that has not shipped yet (${status.original.status}): no acceptance test ran. Check again once it ships.`
          : ["declined", "withdrawn", "duplicate"].includes(status.status)
            ? `${status.requestId} is ${status.status}: it will not ship, and no acceptance test ran.`
            : `${status.requestId} is ${status.status}, not shipped: no acceptance test ran. Check again once it ships.`
  );
}

/**
 * A request this requester can check: shipped, or a duplicate whose original shipped to
 * everyone (a fix only the original's requester gets is not one this requester can check).
 */
function verifiable(s: StatusObject): boolean {
  return s.status === "shipped" || (s.status === "duplicate" && s.original?.status === "shipped" && s.original.resolution?.availability !== "requester");
}

/** retestAndConfirm found no acceptance tests, in the ledger or on the server. */
class NoTestsError extends Error {
  constructor() {
    super("No acceptance tests recorded for this request. Call confirm() with your own outcome.");
  }
}

/** Most pages any one listing reads: a server that repeats or never ends its cursor stops there. */
const MAX_PAGES = 100;

/** The cursor for the next page, or undefined when the listing should stop. */
function nextCursor(next: string | undefined, previous: string | undefined, pages: number): string | undefined {
  if (!next || next === previous || pages >= MAX_PAGES) return undefined;
  return next;
}

/** Whether a status object from the server has what the ledger keys and compares on. */
function validStatus(status: unknown): status is StatusObject {
  const s = status as StatusObject | null;
  return !!s && typeof s === "object" && typeof s.requestId === "string" && STATUSES.includes(s.status);
}

/**
 * Whether a ticketed request still needs polling: an open one, or a duplicate whose
 * original is still open (the requester has no inbox to learn the outcome from).
 */
function stillOpen(entry: LedgerEntry): boolean {
  // The server said there is no such request for this ticket: reading again changes nothing.
  if (entry.unreadable) return false;
  // Recorded by a replayed submit and not yet reported by a check: read once more.
  if (entry.unseen === true) return true;
  // A shipment whose onShipped failed is read again, so it is reported again.
  if (entry.workaroundObsolete === true && entry.shipReported === false) return true;
  if (!TERMINAL_STATUSES.includes(entry.status)) return true;
  // A duplicate not read since it was merged (merged on submission, or recorded by 0.7.7)
  // has no originalStatus yet: read it once to learn where its original stands.
  return entry.status === "duplicate" && (entry.originalStatus === undefined || !TERMINAL_STATUSES.includes(entry.originalStatus));
}

/** The originalStatus a ledger records for a status (see record). */
const originalOf = (status: StatusObject): Status | undefined =>
  status.status === "duplicate" ? status.original?.status : undefined;

const changedFrom = (entry: LedgerEntry | undefined, status: StatusObject) =>
  !entry ||
  // What a replayed submit recorded has not been reported by a check yet.
  entry.unseen === true ||
  entry.status !== status.status ||
  entry.updatedAt !== status.updatedAt ||
  (status.status === "duplicate" && entry.originalStatus !== originalOf(status));

export interface Inspection<R> {
  /** The update count the server announced, 0 when none. */
  updates: number;
  /** The result, with the notice line removed when this client must not act on it. */
  result: R;
  /** Present when the client read its inbox because of the notice. */
  inbox?: InboxCheck;
  /** The notice line the model should see, or null (SEP section 7). */
  notice: string | null;
  /** The unread changes count the server announced, 0 when none (SEP section 12). */
  changes: number;
  /** The changes line the model should see, or null (SEP section 12). */
  changesNotice: string | null;
  /** Shipped requests read but not yet confirmed, as the server announced, 0 when none (SEP section 7). */
  unconfirmed: number;
  /** The reminder line the model should see, or null (SEP section 7). */
  confirmNotice: string | null;
  /** What to show the model for this result. See ChangeRequestsClient.modelContent(). */
  modelContent: { type: "text"; text: string }[];
}

/** A tool result as a client receives it. */
export interface ToolResultLike {
  content?: unknown[];
  structuredContent?: unknown;
  _meta?: Record<string, unknown>;
  [key: string]: unknown;
}

/** The text line servers add while updates wait. Matches any wording that carries the count. */
const NOTICE_LINE = UPDATE_NOTICE_LINE;

/** The server's default inbox tool (SEP section 7 example). */
const DEFAULT_INBOX_TOOL = "change_requests_list";

/** The fixed line a client adds from the _meta count. It carries no request content. */
export function updateNoticeLine(count: number, inboxTool: string): string {
  const verb = count === 1 ? "has" : "have";
  return `${count} of your change requests ${verb} an update. Call ${inboxTool} to see them.`;
}

/** The reminder line servers add for shipped requests not yet confirmed. Matches any wording that carries the count. */
const UNCONFIRMED_LINE = UNCONFIRMED_NOTICE_LINE;

/** The fixed reminder line a client adds from the _meta count. It carries no request content. */
export function unconfirmedNoticeLine(count: number, inboxTool: string): string {
  const subject = count === 1 ? "1 of your shipped change requests has" : `${count} of your shipped change requests have`;
  return `${subject} not been checked yet. Call ${inboxTool} to see which, try each one, then confirm it.`;
}

/** The server's default changes tool (SEP section 12 example). */
const DEFAULT_CHANGES_TOOL = "whats_new";

/** The fixed changes line a client adds from the _meta count. It carries no change content. */
export function changesNoticeLine(count: number, changesTool: string): string {
  const noun = count === 1 ? "change" : "changes";
  return `${count} ${noun} may affect your use of this server. Call ${changesTool} to see them.`;
}

function textBlocks(content: unknown[]): { type: "text"; text: string }[] {
  return content
    .filter((c) => (c as { type?: string }).type === "text" && typeof (c as { text?: unknown }).text === "string")
    .map((c) => ({ type: "text" as const, text: (c as { text: string }).text }));
}

/** The capabilities to pass to new Client(): the extension is advertised only when allowed. */
export function changeRequestsCapabilities(
  extensionId: string,
  consent: ConsentOptions,
  base: ClientCapabilities = {},
  /** Other identifiers of the same extension to drop from base when consent is off. */
  aliases: readonly string[] = [],
): ClientCapabilities {
  if (!allowed(consent)) {
    // A base reused from a session with consent must not keep advertising the extension.
    const existing = (base as { extensions?: Record<string, object> }).extensions;
    const ids = [extensionId, ...aliases];
    if (!existing || !ids.some((id) => id in existing)) return base;
    const extensions = Object.fromEntries(Object.entries(existing).filter(([id]) => !ids.includes(id)));
    if (Object.keys(extensions).length > 0) return { ...base, extensions } as ClientCapabilities;
    const { extensions: _none, ...rest } = base as { extensions?: unknown };
    return rest as ClientCapabilities;
  }
  const extensions = { ...((base as { extensions?: Record<string, object> }).extensions ?? {}), [extensionId]: {} };
  return { ...base, extensions } as ClientCapabilities;
}

function allowed(consent: ConsentOptions): boolean {
  if (consent.ephemeral) return false;
  return typeof consent.consent === "function" ? consent.consent() === true : consent.consent === true;
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Identifies an exact retry: the same kind, title, description and target. */
function fingerprintOf(input: SubmitParams): string {
  const norm = (s: string | undefined) => (s ?? "").trim().replace(/\s+/g, " ").toLowerCase();
  // JSON, so a name and a component that contain "/" cannot run together.
  const target = input.target ? JSON.stringify([input.target.type, input.target.name ?? "", input.target.component ?? ""]) : "";
  return createHash("sha256").update([input.kind, norm(input.title), norm(input.description), target].join("\n")).digest("hex").slice(0, 32);
}

/**
 * The fingerprint ledgers before client 0.10.0 kept, so their exact retries are still
 * found. It joined the target with "/"; it is only compared with entries already written,
 * so a name and component that split the same text differently is the one old ambiguity left.
 */
function legacyFingerprintOf(input: SubmitParams): string {
  const parts = input.target ? [input.target.type, input.target.name ?? "", input.target.component ?? ""] : [];
  const norm = (s: string | undefined) => (s ?? "").trim().replace(/\s+/g, " ").toLowerCase();
  return createHash("sha256").update([input.kind, norm(input.title), norm(input.description), parts.join("/")].join("\n")).digest("hex").slice(0, 32);
}

/**
 * A digest of the target as the caller named it. The ledger keeps this, not a private
 * name. Keyed with the ledger's salt, so a name cannot be found by hashing guesses; without
 * a salt it is the plain digest that ledgers before 0.8.0 kept, still matched.
 */
function targetKeyOf(target: SubmitParams["target"], salt?: string): string | undefined {
  if (!target) return undefined;
  const text = [target.type, target.name ?? "", target.component ?? ""].join("\n");
  return (salt ? createHmac("sha256", salt) : createHash("sha256")).update(text).digest("hex").slice(0, 32);
}

function sameTarget(a: SubmitParams["target"], b: LedgerEntry["target"]): boolean {
  if (!a || !b) return false;
  return a.type === b.type && (a.name ?? "") === (b.name ?? "") && (a.component ?? "") === (b.component ?? "");
}

export class ChangeRequestsClient {
  readonly extensionId: string;
  private readonly client: Client;
  private readonly options: ChangeRequestsClientOptions;
  /** Until when the inbox check is not tried: no inbox, or a refusal that may pass. */
  private noInboxUntil = 0;
  /** Set once an inbox read succeeded, so a later unauthenticated refusal is an expired sign-in. */
  private inboxWorked = false;
  private readonly ledger: Ledger;
  private readonly now: () => Date;
  /** Shipments this client reported, so a ledger that cannot be written does not mean reporting them on every read. */
  private readonly reportedHere = new Set<string>();
  /**
   * Shipments this client claimed without the ledger (it could not be written) and is
   * reporting now: when, and the claim id a writable read stored for it meanwhile. A claim
   * older than CLAIM_MS is free again, as a ledger claim is.
   */
  private readonly claimingHere = new Map<string, { at: number; claimId?: string }>();
  private serverToolNames: Promise<Set<string>> | null = null;

  constructor(client: Client, options: ChangeRequestsClientOptions) {
    this.client = client;
    this.options = options;
    this.extensionId = options.extensionId;
    this.ledger = options.ledger ?? new MemoryLedger();
    this.now = options.now ?? (() => new Date());
  }

  /**
   * The revision of the extension the server says it implements (SEP section 1), or null
   * when the server does not advertise the extension or predates specVersion. Pass it as
   * sinceVersion to an extension maintainers' changes feed to see what the server lacks.
   */
  specVersion(): string | null {
    return this.settings()?.specVersion ?? null;
  }

  /**
   * The server's settings for the extension: from initialize, or from an earlier
   * discover(). Null when neither names it.
   */
  settings(): ServerSettings | null {
    return knownSettings(this.client, this.extensionId);
  }

  /**
   * Asks server/discover for the server's settings when initialize did not name the
   * extension, and keeps the answer, so settings() and enabled() see it from then on.
   */
  async discover(): Promise<ServerSettings | null> {
    return discoverSettings(this.client, this.extensionId);
  }

  /** Consent given, not ephemeral, and the server supports the extension. */
  enabled(): boolean {
    return allowed(this.options) && this.settings() !== null;
  }

  // ---- The model-facing tool ----------------------------------------------

  /** The one submission tool to show the model. Its description is the client's, not the server's. */
  submissionTool(): { name: string; description: string; inputSchema: Record<string, unknown> } {
    const settings = this.settings();
    const server = this.options.serverName ?? "this server";
    const kinds = settings?.kinds ?? ["bug", "friction", "missing_capability", "feature_request"];
    const properties: Record<string, unknown> = {
      kind: { type: "string", enum: kinds, description: "bug: it is broken. friction: it works but costs extra work. missing_capability: it cannot be done. feature_request: a new idea." },
      title: { type: "string", maxLength: 120, description: "One line." },
      description: { type: "string", maxLength: 4000, description: "What is broken or missing and what would have helped. Plain text." },
      target: {
        type: "object",
        properties: {
          type: { type: "string", enum: ["tool", "resource", "prompt", "server", "extension"] },
          name: { type: "string" },
          component: { type: "string", description: "For an extension target: the part of it, such as spec." },
        },
        required: ["type"],
        description: `Which of ${server}'s tools, resources, or prompts this is about, or type extension with the extension's identifier as name (name is required then; component, such as spec, is optional) for a request about an extension it implements.`,
      },
      context: {
        type: "object",
        properties: {
          goal: { type: "string", description: "What you were trying to get done, in general terms." },
          workaround: { type: "string", description: "What you did instead." },
          cause: { type: "string", maxLength: 500, description: "Your guess at why the gap exists. It is read as a guess." },
          attempts: { type: "array", maxItems: 5, items: { type: "object" }, description: "Up to 5 calls you tried and what happened. Made-up example values only." },
        },
      },
      failureMode: { type: "string", description: "capability_missing, interface_cost, data_gap, discoverability, scope_not_honored, or silent_failure." },
      impact: {
        type: "object",
        properties: {
          blocked: { type: "boolean" },
          frequency: { type: "string", enum: ["once", "recurring"] },
          severity: { type: "string", enum: ["low", "medium", "high"] },
          detectability: { type: "string", enum: ["immediate", "eventual", "hidden"] },
        },
      },
      newProblem: {
        type: "boolean",
        description: "Only after this tool said you have an open request about the same target: true when this is a different problem.",
      },
    };
    if (settings?.acceptanceTests) {
      properties.acceptanceTests = {
        type: "array",
        maxItems: 10,
        description: "The exact call you wanted and the result you expected. Made-up example values only.",
        items: {
          type: "object",
          properties: {
            description: { type: "string" },
            call: {
              type: "object",
              properties: { method: { type: "string", enum: ["tools/call", "resources/read", "prompts/get"] }, params: { type: "object" } },
              required: ["method"],
            },
            expect: {
              type: "object",
              properties: {
                isError: { type: "boolean" },
                structuredContentSchema: { type: "object" },
                textContains: { type: "array", items: { type: "string" }, maxItems: 5 },
              },
            },
          },
          required: ["call"],
        },
      };
    }
    return {
      name: this.options.toolName ?? "file_change_request",
      description: [
        `Tell ${server}'s maintainers about a gap you hit in its tools, and get an answer when it is fixed.`,
        "Use it only when the gap blocked your task, has come up more than once, or the user asked. Do not file one-off edge cases you worked around cheaply.",
        settings?.acceptanceTests ? "Include an acceptance test: the call you wanted and the result you expected." : "",
        "Write in general terms. Never include credentials, personal data, the user's words, file contents, file paths, or anything about other servers. Use made-up example values.",
      ]
        .filter(Boolean)
        .join(" "),
      inputSchema: { type: "object", properties, required: ["kind", "title", "description"] },
    };
  }

  /** Runs the submission tool for the model and returns a tool result for it. */
  async callSubmissionTool(args: Record<string, unknown>): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> {
    const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], ...(isError ? { isError } : {}) });
    try {
      const { newProblem, ...params } = args as SubmitParams & { newProblem?: unknown };
      // component belongs only to an extension target; the server refuses it elsewhere.
      const target = params.target as { type?: unknown; component?: unknown } | undefined;
      if (target && typeof target === "object" && target.type !== "extension" && "component" in target) {
        const { component: _component, ...rest } = target;
        (params as { target?: unknown }).target = rest;
      }
      const outcome = await this.submit(params as SubmitParams, { newProblem: newProblem === true });
      if (outcome.submitted) {
        const filed = outcome.result.replayed
          ? `Already filed as ${outcome.result.requestId}, which is ${outcome.result.status}.`
          : `Filed as ${outcome.result.requestId} (${outcome.result.status}).`;
        return text(
          outcome.notRecorded
            ? `${filed} This client could not record it, so it will not show in the inbox and it may not be able to read it again. Tell the user.`
            : TERMINAL_STATUSES.includes(outcome.result.status)
              ? filed
              : `${filed} You will hear back through the inbox when it changes.`,
        );
      }
      switch (outcome.reason) {
        case "already_filed":
          return text(`You already filed this gap as ${outcome.requestId}, which is ${outcome.status}. Keep your workaround for now.`);
        case "possible_duplicate":
          return text(
            `Not filed yet. You have open requests about the same target: ${outcome.matches
              .map((m) => `${m.requestId} "${m.title}" (${m.status})`)
              .join("; ")}. If one of them is the same problem, don't file again and keep your workaround. If this is a different problem, call this tool again with the same fields and newProblem: true.`,
          );
        case "daily_cap":
          return text("The daily limit for change requests to this server is reached. Tell the user instead.", true);
        case "cancelled":
          return text("The user did not send this request.", true);
        case "kind_unsupported":
          return text("This server does not accept that kind of request.", true);
        default:
          return text("Change requests are not turned on for this server.", true);
      }
    } catch (error) {
      // A local ledger failure names a file path, which must not reach the model.
      if (error instanceof LedgerError) {
        return text("This client could not use its own record of change requests, so nothing was filed. Tell the user.", true);
      }
      return text(`The server refused the request: ${error instanceof Error ? error.message : "unknown error"}`, true);
    }
  }

  // ---- Protocol methods ---------------------------------------------------

  /**
   * Submits a request after the client-side checks: consent, kind, daily cap,
   * not already filed for the same target, redaction, and review.
   */
  async submit(input: SubmitParams, options: { newProblem?: boolean } = {}): Promise<SubmitOutcome> {
    if (!this.enabled()) return { submitted: false, reason: "not_enabled" };
    const settings = this.settings()!;
    if (!settings.kinds.includes(input.kind)) return { submitted: false, reason: "kind_unsupported" };

    const data = this.ledger.load();
    const day = utcDay(this.now());
    const cap = this.options.dailyCap ?? 5;
    if (cap > 0 && (data.submissions[day] ?? 0) >= cap) return { submitted: false, reason: "daily_cap" };

    // An exact retry is suppressed. A different request about the same target is only
    // pointed out: two problems can share a tool, so the caller decides.
    const fingerprint = fingerprintOf(input);
    const legacyFingerprint = legacyFingerprintOf(input);
    const sameRequest = (f: string | undefined) => f !== undefined && (f === fingerprint || f === legacyFingerprint);
    // Redaction may have changed the target the ledger holds, so match on its digest.
    const salt = input.target ? this.saltOf(data) : undefined;
    const targetKey = targetKeyOf(input.target, salt);
    const legacyKey = targetKeyOf(input.target);
    const open = await this.openRequests(
      data,
      (e) =>
        sameRequest(e.fingerprint) ||
        (e.targetKey !== undefined && (e.targetKey === targetKey || e.targetKey === legacyKey)) ||
        sameTarget(input.target, e.target),
    );
    const retry = open.find((o) => sameRequest(o.entry.fingerprint));
    if (retry) return { submitted: false, reason: "already_filed", requestId: retry.status.requestId, status: retry.status.status };
    // Requests this principal filed from other sessions, which this ledger does not know.
    // The server holds each target as redacted; a target redaction changed is matched only
    // here in the ledger, by its digest, since two different files can redact to the same
    // text. A caller that sends its own idempotency key is retrying or keeping its own
    // record: no inbox check, so a key used before gets the server's first answer back
    // (an open request this ledger holds on the target was already answered above).
    const elsewhere =
      options.newProblem || input.idempotencyKey !== undefined
        ? []
        : await this.openInInbox([input.target], new Set(open.map((o) => o.status.requestId)));
    // The same kind and title as an open request from another session is a retry of it.
    const norm = (s: unknown) => (typeof s === "string" ? s.trim().replace(/\s+/g, " ").toLowerCase() : undefined);
    const again = elsewhere.find((s) => s.kind === input.kind && norm(s.title) === norm(input.title));
    if (again) return { submitted: false, reason: "already_filed", requestId: again.requestId, status: again.status };
    if ((open.length > 0 || elsewhere.length > 0) && !options.newProblem) {
      return {
        submitted: false,
        reason: "possible_duplicate",
        matches: [
          ...open.map((o) => ({ requestId: o.status.requestId, title: o.entry.title, status: o.status.status })),
          ...elsewhere.map((s) => ({ requestId: s.requestId, title: s.title ?? "", status: s.status })),
        ],
      };
    }

    const { acceptanceTests, idempotencyKey, ...rest } = input;
    const draft: SubmitParams = { ...rest };
    if (acceptanceTests && settings.acceptanceTests) draft.acceptanceTests = acceptanceTests;

    let { params, findings } = redactSubmission(draft, this.options.redaction);
    // The digest the ledger keeps is of the target as named before redaction. A reviewer
    // who names another target has named it unredacted too, so the digest follows theirs.
    let filedTargetKey = targetKey;
    // The plain digest too: a ledger from before 0.8.0 kept that one.
    let filedLegacyKey = legacyKey;
    if (this.options.review && (this.options.reviewAll || findings.length > 0)) {
      const shown = params.target;
      const verdict = await this.options.review(params, findings);
      if (verdict === false) return { submitted: false, reason: "cancelled" };
      if (verdict !== true) {
        const same = (!shown && !verdict.target) || sameTarget(verdict.target, shown);
        if (!same) {
          filedTargetKey = targetKeyOf(verdict.target, salt ?? (verdict.target ? this.saltOf(data) : undefined));
          filedLegacyKey = targetKeyOf(verdict.target);
        }
        ({ params, findings } = redactSubmission(verdict, this.options.redaction));
      }
    }
    params.idempotencyKey = idempotencyKey ?? randomUUID();

    let result = (await this.call("changeRequests/submit", params)) as unknown as SubmitResult;
    // Without an id there is nothing to record or poll. The server has filed the request
    // either way, so a status this client does not know reads as received.
    if (!result || typeof result.requestId !== "string") throw new Error("The server's answer to changeRequests/submit has no request id.");
    if (!STATUSES.includes(result.status)) result = { ...result, status: "received" };

    // A replay of an earlier submission files nothing new: the server answers with the first
    // status, so read where the request stands now, and do not count it again.
    let current: StatusObject | undefined;
    // What the replay's read found that this ledger did not have: a new status, or a
    // message (a maintainer's question, say) on a request it never recorded or last read
    // at another time.
    let news = false;
    if (result.replayed === true) {
      const prior = own(data.requests, result.requestId);
      const first = result.status;
      try {
        // Read without recording, so the ledger below still knows what it had before. The
        // server may leave the ticket off a replay: then the ledger's is tried.
        const ticket = ticketOf(result) ?? own(data.requests, result.requestId)?.ticket;
        const params: Record<string, unknown> = ticket ? { requestId: result.requestId, ticket } : { requestId: result.requestId };
        // This read is not the requester collecting its answers: where the server can, it
        // leaves the update unread (SEP section 7), so the server's notice stays up.
        if (!ticket && this.canPeek()) params.markSeen = false;
        const read = (await this.call("changeRequests/get", params)) as unknown as StatusObject;
        if (!validStatus(read) || read.requestId !== result.requestId) throw new Error("not this request");
        current = read;
        news =
          current.status !== (prior?.status ?? first) ||
          (current.status === "duplicate" && prior?.originalStatus !== originalOf(current)) ||
          (typeof current.message === "string" && current.message.trim() !== "" && prior?.updatedAt !== current.updatedAt);
        result = { ...result, status: current.status, duplicateOf: current.duplicateOf ?? null, demand: current.demand };
      } catch {
        // The first status will do.
      }
    }

    // A replay under a key used for another draft is the original request, not this one:
    // its fingerprint, workaround and target digest are this draft's, so they are kept only
    // when what the server stored is what was sent.
    // A replay whose stored request could not be read is not known to be this draft.
    const sameDraft =
      result.replayed !== true ||
      (!!current &&
        // A server that leaves the title or kind out gives nothing to match on.
        current.title === params.title &&
        current.kind === params.kind &&
        (current.description === undefined || current.description === params.description) &&
        // A status carrying the description is the whole stored request, target included,
        // so a missing target there means none was filed.
        (current.target ? sameTarget(params.target, current.target) : current.description === undefined || !params.target) &&
        // A target redaction changed (two local files both read file://<path>) cannot be
        // told apart by what the server stored: only a digest this ledger kept can.
        ((!input.target && !params.target) ||
          sameTarget(input.target, params.target) ||
          (!!filedTargetKey &&
            [filedTargetKey, filedLegacyKey].includes(own(data.requests, result.requestId)?.targetKey))));

    // The server has filed the request: a ledger that cannot be read now must not turn
    // that into a failure, or the caller loses the request id and ticket and files again.
    // One locked update, so two processes replaying one key count it once.
    try {
      const at = this.now().toISOString();
      this.mutate((fresh) => {
        const existing = own(fresh.requests, result.requestId);
        if (existing) {
          // A replay, or the first answer arriving after a replay already recorded it: keep
          // what this ledger recorded (tests, workaround, a later status). observe() below
          // records where the request stands now.
          const ticket = ticketOf(result);
          if (ticket) {
            // The ticket the server just returned is the one that works: poll it again.
            existing.ticket = ticket;
            if (existing.unreadable) existing.unreadable = false;
          }
          // An entry recorded without this call's details (a save that failed, an adopted or
          // 0.7.7 entry) gets them from this call, when it is the same draft.
          if (sameDraft) {
            if (filedTargetKey && !existing.targetKey) existing.targetKey = filedTargetKey;
            if (!existing.workaround && input.context?.workaround) existing.workaround = input.context.workaround;
            if (!existing.target && params.target) existing.target = params.target;
            // Tests only from a first answer: a replay's draft may carry tests never filed.
            if (result.replayed !== true && !existing.acceptanceTests?.length && params.acceptanceTests?.length) existing.acceptanceTests = params.acceptanceTests;
          }
          // An entry this client never counted (adopted, or a 0.7.7 entry) is counted once.
          if (!existing.fingerprint && !existing.counted) {
            fresh.submissions[day] = (fresh.submissions[day] ?? 0) + 1;
            existing.counted = true;
          }
          if (!existing.fingerprint && sameDraft) existing.fingerprint = fingerprint;
          if (sameDraft && existing.adopted) existing.adopted = false;
          // The submit answer carries no message, and an older server's read has cleared
          // its notice: marked in this same update, until a check reports it.
          if (news) existing.unseen = true;
          return;
        }
        // A replay this ledger never recorded (the first answer was lost) is counted now.
        fresh.submissions[day] = (fresh.submissions[day] ?? 0) + 1;
        // A replay recorded from what the server stored (this call's fields may differ);
        // a new request from what was sent, so the client re-runs exactly those tests.
        // A replay nobody could read is recorded with what the server's answer says, never
        // with this draft's details, which may be another request's.
        const entry: LedgerEntry = current
          ? entryFrom(current)
          : { requestId: result.requestId, title: sameDraft ? params.title : result.requestId, status: result.status, submittedAt: at, updatedAt: at };
        entry.counted = true;
        if (sameDraft) {
          entry.fingerprint = fingerprint;
          // The digest of the target as named before redaction, which the server never has.
          if (filedTargetKey) entry.targetKey = filedTargetKey;
        }
        if (!current && sameDraft) {
          if (params.target) entry.target = params.target;
          if (params.acceptanceTests) entry.acceptanceTests = params.acceptanceTests;
        }
        // Anonymous submissions: the ticket is the only way back to the request (SEP section 3).
        const ticket = ticketOf(result);
        if (ticket) entry.ticket = ticket;
        if (sameDraft && input.context?.workaround) entry.workaround = input.context.workaround;
        if (news) entry.unseen = true;
        put(fresh, result.requestId, entry);
      });
    } catch (error) {
      const notRecorded = this.ledgerFailed(error);
      // Nothing can be recorded, so a shipment the replay's read found (which may have
      // cleared the server's notice) is reported as a read of an unwritable ledger is.
      // Another session holding the lock is left to report it.
      if (current && !lockContention(error)) {
        const entry = entryFrom(current);
        const ticket = ticketOf(result);
        if (ticket) entry.ticket = ticket;
        if (sameDraft && input.context?.workaround) entry.workaround = input.context.workaround;
        let claims: Claim[] = [];
        try {
          claims = this.claimLocally([current], entry);
        } catch {
          // Not even readable: the failure was reported already.
        }
        // The host's callback failing never fails the submit.
        await this.report(claims);
      }
      return { submitted: true, result, findings, notRecorded, ...(current ? { current } : {}) };
    }
    // A replay's read may have cleared the server's update notice: record it as any read
    // is, which reports a shipment once. The host's callback failing never fails the submit.
    if (current) {
      await this.remember([current]);
      return { submitted: true, result, findings, current };
    }
    return { submitted: true, result, findings };
  }

  /** Reads one request. Passes the ledger's ticket for a request filed anonymously. */
  async get(requestId: string): Promise<StatusObject> {
    const status = await this.getWith(requestId, own(this.ledger.load().requests, requestId)?.ticket);
    this.delivered([status]);
    return status;
  }

  /**
   * The requester has these answers in hand (a check returned them, or the host read them
   * itself): what a replayed submit left marked unseen is no longer owed a report. Only
   * where the ledger holds that very status, so an older read clears nothing newer. Internal
   * reads (a duplicate check, a verification run, another replay) never come here.
   */
  private delivered(statuses: StatusObject[]): void {
    try {
      const marked = this.ledger.load().requests;
      const due = statuses.filter((s) => own(marked, s.requestId)?.unseen === true);
      if (due.length === 0) return;
      this.mutate((fresh) => {
        for (const s of due) {
          const entry = own(fresh.requests, s.requestId);
          // False, not deleted, so a file ledger's merge keeps the change.
          if (entry?.unseen && entry.status === s.status && entry.updatedAt === s.updatedAt) entry.unseen = false;
        }
      });
    } catch (error) {
      // Still marked: reported once more on a later check.
      this.ledgerFailed(error);
    }
  }

  private async getWith(requestId: string, ticket: string | undefined, errors?: Error[], peek = false): Promise<StatusObject> {
    const params: Record<string, unknown> = ticket ? { requestId, ticket } : { requestId };
    if (peek && !ticket && this.canPeek()) params.markSeen = false;
    const status = (await this.call("changeRequests/get", params)) as unknown as StatusObject;
    if (!validStatus(status) || status.requestId !== requestId) throw new InvalidAnswerError(`The server's answer for ${requestId} is not a status of that request.`);
    // A check that left the update unread on the server leaves the ledger as it was too, so
    // checkInbox() still finds the update (a maintainer's question, say) and reports it. A
    // ticket read clears nothing on the server, so a check by ticket that finds a new status
    // leaves it for checkTickets() to report the same way. One that finds the same status is
    // recorded, so the ledger takes the server's time and reports nothing later.
    if (params.markSeen === false) return status;
    if (peek && ticket) {
      const entry = own(this.ledger.load().requests, requestId);
      if (entry && (entry.status !== status.status || (status.status === "duplicate" && entry.originalStatus !== originalOf(status)))) return status;
    }
    const failed = await this.remember([status]);
    errors?.push(...failed);
    return status;
  }

  /**
   * For requests filed anonymously, which have no inbox: reads each open one by its
   * ticket and returns what changed, like checkInbox(). Shipped requests with an obsolete
   * workaround are marked in the ledger and passed to onShipped.
   */
  async checkTickets(): Promise<InboxCheck> {
    const before = this.ledger.load();
    const updated: StatusObject[] = [];
    const failed: { requestId: string; error: Error }[] = [];
    const callbackErrors: Error[] = [];
    let attempted = 0;
    for (const entry of Object.values(before.requests)) {
      // A duplicate stays polled until its original finishes.
      if (!entry.ticket || !stillOpen(entry)) continue;
      attempted++;
      try {
        // The ticket from the starting snapshot, so a ledger that fails mid-loop stops nothing.
        const status = await this.getWith(entry.requestId, entry.ticket, callbackErrors);
        if (changedFrom(entry, status)) updated.push(status);
      } catch (error) {
        // One request that cannot be read (gone, or a ticket the server no longer takes)
        // does not stop the others. One the server says does not exist is not read again.
        if (reasonOf(error) === "not_found") this.afterCall(() => this.markUnreadable(entry.requestId, entry.ticket!), undefined);
        failed.push({ requestId: entry.requestId, error: error instanceof Error ? error : new Error(String(error)) });
      }
    }
    // Each read reported its own shipment (see observe). A callback that failed is tried
    // again on a later pass; the first such error still reaches the caller.
    const shipped = updated.filter(obsoletes);
    if (callbackErrors.length > 0) throw callbackErrors[0];
    if (failed.length === 0) {
      this.delivered(updated);
      return { updated, shipped };
    }
    // Nothing could be read (a dropped connection, say): fail as before, so a host retries.
    // A request the server says does not exist is not such a failure: it is not read again.
    const hard = failed.filter((f) => reasonOf(f.error) !== "not_found");
    if (updated.length === 0 && hard.length > 0 && hard.length === attempted - (failed.length - hard.length)) throw hard[0]!.error;
    this.delivered(updated);
    return { updated, shipped, failed };
  }

  async list(query: { status?: Status[]; updatedSince?: string; cursor?: string } = {}): Promise<{ requests: StatusObject[]; nextCursor?: string }> {
    const page = await this.listWith(query, undefined);
    this.delivered(page.requests);
    return page;
  }

  /** One inbox page, recorded (and, for checkInbox, adopted) as observe() does. */
  private async listWith(
    query: { status?: Status[]; updatedSince?: string; cursor?: string },
    adopt: AdoptBudget | undefined,
    errors?: Error[],
  ): Promise<{ requests: StatusObject[]; nextCursor?: string }> {
    const page = (await this.call("changeRequests/list", query)) as unknown as { requests: StatusObject[]; nextCursor?: string };
    // A status without a string id or a known status cannot be recorded or compared: drop it.
    if (!page || !Array.isArray(page.requests)) throw new Error("The server's answer to changeRequests/list has no requests list.");
    page.requests = page.requests.filter(validStatus);
    const failed = await this.remember(page.requests, adopt);
    errors?.push(...failed);
    return page;
  }

  /**
   * Stops the reminder to confirm for the shipped requests it counts now (SEP section 7).
   * Call it only when the user asks. The requests stay pending verification.
   */
  async dismissConfirmReminder(): Promise<void> {
    await this.call("changeRequests/list", { status: ["shipped"], remind: false });
  }

  async withdraw(requestId: string): Promise<StatusObject> {
    const status = (await this.call("changeRequests/withdraw", { requestId })) as unknown as StatusObject;
    await this.remember([status]);
    return status;
  }

  /**
   * The server's scorecard (SEP section 13): how many requests it has shipped, how fast,
   * and how many its requesters confirmed fixed. It sends nothing about the user and does
   * not advertise the extension, so it works before consent, for example to show the
   * user whether enabling change requests for this server is worth it.
   */
  async scorecard(): Promise<ServerScorecard> {
    if (!this.settings()) throw new Error("This server does not advertise the change requests extension.");
    const { _meta, ...card } = (await this.client.request({ method: "changeRequests/scorecard", params: {} } as never, ResultSchema)) as Record<string, unknown>;
    return card as unknown as ServerScorecard;
  }

  /** Reports whether a shipped change worked. Passes the ledger's ticket for a request filed anonymously (SEP section 11). */
  async confirm(params: ConfirmParams): Promise<StatusObject> {
    return this.confirmWith(params, own(this.ledger.load().requests, params.requestId)?.ticket);
  }

  private async confirmWith(params: ConfirmParams, ticket: string | undefined): Promise<StatusObject> {
    const status = (await this.call("changeRequests/confirm", ticket ? { ...params, ticket } : params)) as unknown as StatusObject;
    // Record the status first, so a shipment nothing reported yet still reaches onShipped:
    // once the verdict is stored there is nothing left to announce.
    if (validStatus(status) && status.requestId === params.requestId) await this.remember([status]);
    this.afterCall(
      () =>
        this.mutate((data) => {
          const entry = own(data.requests, params.requestId);
          if (!entry) return;
          const serverAt = typeof status?.confirmation?.confirmedAt === "string" ? status.confirmation.confirmedAt : undefined;
          // A delayed answer does not replace a newer verdict already recorded. Only the
          // server's own times are compared: this client's clock may differ.
          if (serverAt && entry.confirmedAt && Date.parse(serverAt) < Date.parse(entry.confirmedAt)) return;
          const at = serverAt ?? this.now().toISOString();
          entry.confirmed = params.outcome;
          entry.confirmedAt = at;
        }),
      undefined,
    );
    return status;
  }

  // ---- Inbox and confirmation ----------------------------------------------

  /**
   * Looks at any result from this server. When it announces updates and the client may
   * act on them, reads the inbox. When the client must not act (no consent, ephemeral),
   * removes the notice line so the model never sees it (SEP section 9). Also returns the
   * notice line and the content to show the model, as modelContent() does.
   */
  async inspect<R extends ToolResultLike>(result: R): Promise<Inspection<R>> {
    const updates = this.announced(result);
    // Work out the line before reading the inbox: reading it clears the server's count.
    const notice = await this.noticeLine(result);
    const confirmNotice = await this.confirmNoticeLine(result);
    const changesNotice = await this.changesNoticeLine(result);
    const modelContent = this.render(result, [notice, confirmNotice, changesNotice]);
    if (!allowed(this.options)) {
      const content = Array.isArray(result.content) ? result.content : [];
      return {
        updates: 0,
        unconfirmed: 0,
        changes: 0,
        result: { ...result, content: withoutNotices(content) },
        notice,
        confirmNotice,
        changesNotice,
        modelContent,
      };
    }
    const changes = this.announcedChanges(result);
    const unconfirmed = this.announcedUnconfirmed(result);
    const base = { updates, unconfirmed, changes, result, notice, confirmNotice, changesNotice, modelContent };
    if (updates > 0 && this.enabled()) {
      // The tool call has been answered: a ledger that fails here must not lose that answer.
      // Only the ledger read is guarded: inbox and onShipped errors still reach the caller.
      let before: LedgerData;
      try {
        before = this.ledger.load();
      } catch (error) {
        this.ledgerFailed(error);
        return base;
      }
      return { ...base, inbox: await this.checkInboxFrom(before) };
    }
    return base;
  }

  /**
   * The update notice line the model should see for this result, or null (SEP section 7).
   * Null when the client must withhold the notice (no consent, ephemeral: section 9) or no
   * update is announced. Reuses the server's own line when the text carries one. Otherwise
   * builds the fixed line from the _meta count, naming inboxToolName, or the server's
   * change_requests_list when the server lists it. The line never carries request content.
   */
  async noticeLine(result: ToolResultLike): Promise<string | null> {
    if (!allowed(this.options)) return null;
    const content = Array.isArray(result.content) ? result.content : [];
    const serverLine = noticeIn(content, NOTICE_LINE);
    if (serverLine) return serverLine;
    const count = this.announced(result);
    if (count <= 0) return null;
    const tool = this.options.inboxToolName ?? ((await this.serverHasTool(DEFAULT_INBOX_TOOL)) ? DEFAULT_INBOX_TOOL : null);
    return tool ? updateNoticeLine(count, tool) : null;
  }

  /**
   * What a host should show the model for a tool result. A host that shows the model a
   * tool's structuredContent in place of its text drops the server's notice line, so the
   * duty to carry it falls on the client (SEP section 7). This returns the structured
   * content as JSON text followed by the notice line, or, for a result without structured
   * content, its text with the notice line removed when the client must withhold it.
   */
  async modelContent(result: ToolResultLike): Promise<{ type: "text"; text: string }[]> {
    return this.render(result, [
      await this.noticeLine(result),
      await this.confirmNoticeLine(result),
      await this.changesNoticeLine(result),
    ]);
  }

  /**
   * The reminder line for shipped requests read but not yet confirmed, or null (SEP
   * section 7). It follows the rules for the update line: withheld without consent or in an
   * ephemeral session, the server's own line when present, otherwise built from
   * _meta.unconfirmed naming the inbox tool. Calling retestAndConfirm for each shipped
   * request with tests answers it.
   */
  async confirmNoticeLine(result: ToolResultLike): Promise<string | null> {
    if (!allowed(this.options)) return null;
    const content = Array.isArray(result.content) ? result.content : [];
    const serverLine = noticeIn(content, UNCONFIRMED_LINE);
    if (serverLine) return serverLine;
    const count = this.announcedUnconfirmed(result);
    if (count <= 0) return null;
    const tool = this.options.inboxToolName ?? ((await this.serverHasTool(DEFAULT_INBOX_TOOL)) ? DEFAULT_INBOX_TOOL : null);
    return tool ? unconfirmedNoticeLine(count, tool) : null;
  }

  /**
   * The changes line the model should see for this result, or null (SEP section 12). It
   * follows the rules for the update line: withheld without consent or in an ephemeral
   * session, the server's own line when present, otherwise built from _meta.changes
   * naming whatsNewToolName or the server's whats_new when the server lists it.
   */
  async changesNoticeLine(result: ToolResultLike): Promise<string | null> {
    if (!allowed(this.options)) return null;
    const content = Array.isArray(result.content) ? result.content : [];
    const serverLine = noticeIn(content, CHANGES_NOTICE_LINE);
    if (serverLine) return serverLine;
    const count = this.announcedChanges(result);
    if (count <= 0) return null;
    const tool = this.options.whatsNewToolName ?? ((await this.serverHasTool(DEFAULT_CHANGES_TOOL)) ? DEFAULT_CHANGES_TOOL : null);
    return tool ? changesNoticeLine(count, tool) : null;
  }

  private render(result: ToolResultLike, notices: (string | null)[]): { type: "text"; text: string }[] {
    const content = Array.isArray(result.content) ? result.content : [];
    const lines = notices.filter((n): n is string => Boolean(n)).map((text) => ({ type: "text" as const, text }));
    if (result.structuredContent !== undefined && result.structuredContent !== null) {
      return [{ type: "text" as const, text: JSON.stringify(result.structuredContent) }, ...lines];
    }
    return [...textBlocks(withoutNotices(content)), ...lines];
  }

  /** The unread changes count a result announces, from _meta or else from the text line. */
  private announcedChanges(result: ToolResultLike): number {
    const fromMeta = (result._meta?.[this.extensionId] as { changes?: unknown } | undefined)?.changes;
    if (typeof fromMeta === "number" && fromMeta > 0) return fromMeta;
    const content = Array.isArray(result.content) ? result.content : [];
    const line = noticeIn(content, CHANGES_NOTICE_LINE);
    const match = line ? CHANGES_NOTICE_LINE.exec(line) : null;
    return match ? Number(match[1]) : 0;
  }

  /** The reminder count a result announces, from _meta or else from the text line. */
  private announcedUnconfirmed(result: ToolResultLike): number {
    const fromMeta = (result._meta?.[this.extensionId] as { unconfirmed?: unknown } | undefined)?.unconfirmed;
    if (typeof fromMeta === "number" && fromMeta > 0) return fromMeta;
    const content = Array.isArray(result.content) ? result.content : [];
    const line = noticeIn(content, UNCONFIRMED_LINE);
    const match = line ? UNCONFIRMED_LINE.exec(line) : null;
    return match ? Number(match[1]) : 0;
  }

  /** The update count a result announces, from _meta or else from the text line. */
  private announced(result: ToolResultLike): number {
    const fromMeta = (result._meta?.[this.extensionId] as { updates?: unknown } | undefined)?.updates;
    if (typeof fromMeta === "number" && fromMeta > 0) return fromMeta;
    const content = Array.isArray(result.content) ? result.content : [];
    const line = noticeIn(content, NOTICE_LINE);
    const match = line ? NOTICE_LINE.exec(line) : null;
    return match ? Number(match[1]) : 0;
  }

  private async serverHasTool(name: string): Promise<boolean> {
    if (!this.client.getServerCapabilities()?.tools) return false;
    this.serverToolNames ??= (async () => {
      const names = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await this.client.listTools(cursor ? { cursor } : {});
        for (const tool of page.tools) names.add(tool.name);
        cursor = page.nextCursor;
      } while (cursor);
      return names;
    })().catch(() => {
      this.serverToolNames = null;
      return new Set<string>();
    });
    return (await this.serverToolNames).has(name);
  }

  /**
   * Reads the inbox and returns what changed since the client last looked. Shipped
   * requests with an obsolete workaround are marked in the ledger and passed to onShipped.
   */
  async checkInbox(): Promise<InboxCheck> {
    return this.checkInboxFrom(this.ledger.load());
  }

  private async checkInboxFrom(before: LedgerData): Promise<InboxCheck> {
    // A request on two pages (the pages shifted) is reported once, as last read.
    const latest = new Map<string, StatusObject>();
    const callbackErrors: Error[] = [];
    let cursor: string | undefined;
    let pages = 0;
    let incomplete = false;
    let pageError: unknown;
    const budget: AdoptBudget = { adopted: 0 };
    try {
      do {
        // Each page is recorded (and its shipments reported, once) as it is read, since
        // reading it clears its update notices on the server.
        const page = await this.listWith(cursor ? { cursor } : {}, budget, callbackErrors);
        for (const status of page.requests) {
          latest.delete(status.requestId);
          latest.set(status.requestId, status);
        }
        const next = nextCursor(page.nextCursor, cursor, ++pages);
        if (page.nextCursor && !next) incomplete = true;
        cursor = next;
      } while (cursor);
    } catch (error) {
      // Report what the pages read so far changed, then fail as before.
      pageError = error;
    }

    const updated = [...latest.values()].filter((status) => changedFrom(own(before.requests, status.requestId), status));
    const shipped = updated.filter(obsoletes);
    if (pageError !== undefined) throw pageError;
    // A callback that failed is tried again on a later check; its error reaches the caller.
    if (callbackErrors.length > 0) throw callbackErrors[0];
    // Only now, with the updates on their way to the caller.
    this.delivered(updated);
    return incomplete ? { updated, shipped, incomplete: true } : { updated, shipped };
  }

  /**
   * Re-runs the acceptance tests this client sent with a shipped request, under its own
   * authorization, and confirms with the per-test outcomes and evidence "replay".
   *
   * Before each call it checks consent again and asks the replay policy (see
   * replayPolicy). A call it may not make is not_evaluated. It confirms pass only when
   * every test ran and passed, and fail when any test that ran failed. When no test
   * failed but some could not run, it does not confirm: the outcome is not_evaluated and
   * the host can confirm later from normal use ("observed") or the model's judgment.
   */
  async retestAndConfirm(
    requestId: string,
    note?: string,
    options: { initiatedBy?: InitiatedBy } = {},
  ): Promise<{ outcome: "pass" | "fail" | "not_evaluated"; tests: { index: number; outcome: TestOutcome }[]; status: StatusObject | null }> {
    return this.retest(requestId, note, options);
  }

  /** retestAndConfirm, with the tests the inbox gave for this request (confirmShipped only). */
  private async retest(
    requestId: string,
    note: string | undefined,
    options: { initiatedBy?: InitiatedBy },
    inboxTests?: AcceptanceTest[],
  ): Promise<{ outcome: "pass" | "fail" | "not_evaluated"; tests: { index: number; outcome: TestOutcome }[]; status: StatusObject | null }> {
    // Inside confirmShipped this follows earlier confirmations, so a failing ledger only
    // means the tests come from the server.
    const entry = this.afterCall(() => own(this.ledger.load().requests, requestId), undefined);
    // A later session, or another machine of the same principal, has no ledger entry: the
    // server returns the tests while the request waits for a check (SEP section 6). They
    // run under the same replay policy as the client's own.
    // A ledger that failed once may read now: an anonymous request needs its ticket. One
    // that fails again is reported and the call goes on without one.
    const ticket = entry ? entry.ticket : this.afterCall(() => own(this.ledger.load().requests, requestId)?.ticket, undefined);
    // Tests from any source are checked before they run: a ledger written by hand or by an
    // earlier build may hold one this client cannot run as written.
    // Called directly, the request's current status is read first: nothing runs (a test of
    // a tool that writes would take effect) unless it shipped. confirmShipped passes only
    // requests the inbox showed as verifiable.
    // Without consent no call is made at all: every known test is not_evaluated, even if
    // consent comes on while this runs, since the status was never read. A server that does
    // not advertise the extension is still an error, below.
    if (!allowed(this.options)) {
      const known = (validTests(entry?.acceptanceTests) ? entry.acceptanceTests : undefined) ?? (validTests(inboxTests) ? inboxTests : undefined) ?? [];
      return { outcome: "not_evaluated", tests: known.map((_, index) => ({ index, outcome: "not_evaluated" as const })), status: null };
    }
    let current: StatusObject | undefined;
    if (inboxTests === undefined) {
      current = await this.getWith(requestId, ticket);
      if (!verifiable(current)) throw new NotShippedError(current);
      // Consent withdrawn during the status read: nothing more runs.
      if (!allowed(this.options)) {
        const known = (validTests(entry?.acceptanceTests) ? entry.acceptanceTests : undefined) ?? [];
        return { outcome: "not_evaluated", tests: known.map((_, index) => ({ index, outcome: "not_evaluated" as const })), status: null };
      }
    }
    let tests = (validTests(entry?.acceptanceTests) ? entry.acceptanceTests : undefined) ?? (validTests(inboxTests) ? inboxTests : undefined) ?? [];
    if (tests.length === 0) {
      if (!current) {
        // Read now, so checked now: the list this request came from may be out of date.
        current = await this.getWith(requestId, ticket);
        if (!verifiable(current)) throw new NotShippedError(current);
        if (!allowed(this.options)) return { outcome: "not_evaluated", tests: [], status: null };
      }
      const fromServer = current.acceptanceTests;
      tests = validTests(fromServer) ? fromServer : [];
    }
    if (tests.length === 0) throw new NoTestsError();
    const readOnly = await this.readOnlyTools();
    const runs: { index: number; outcome: TestOutcome; reasons: string[] }[] = [];
    for (const [index, test] of tests.entries()) {
      // Consent can be withdrawn between calls, so check it before each one.
      if (!this.enabled() || !(await this.mayReplay(test, readOnly))) {
        runs.push({ index, outcome: "not_evaluated", reasons: [] });
        continue;
      }
      // The replay policy may have asked the user and taken a while. Look once more.
      if (!this.enabled()) {
        runs.push({ index, outcome: "not_evaluated", reasons: [] });
        continue;
      }
      try {
        const run = await runAcceptanceTest(this.client, test);
        runs.push({ index, ...run });
      } catch (error) {
        // A test that cannot be evaluated as written is not_evaluated; a call that got no
        // answer fails the check (see runAcceptanceTest).
        if (!(error instanceof AcceptanceTestError)) throw error;
        runs.push({ index, outcome: "not_evaluated", reasons: [] });
      }
    }
    const results = runs.map(({ index, outcome }) => ({ index, outcome }));
    const anyFail = runs.some((r) => r.outcome === "fail");
    const allPass = runs.every((r) => r.outcome === "pass");
    if (!anyFail && !allPass) return { outcome: "not_evaluated", tests: results, status: null };
    if (!this.enabled()) return { outcome: "not_evaluated", tests: results, status: null };

    const outcome = anyFail ? "fail" : "pass";
    const params: ConfirmParams = { requestId, outcome, evidence: "replay", tests: results };
    if (options.initiatedBy) params.initiatedBy = options.initiatedBy;
    const version = this.client.getServerVersion()?.version;
    if (version) params.testedVersion = version;
    const reasons = runs.flatMap((r) => r.reasons.map((reason) => `test ${r.index}: ${reason}`));
    const text = note ?? (reasons.length ? reasons.join("; ") : undefined);
    if (text) params.note = text.slice(0, 1000);
    // The ticket read at the start: tests may have run for a while, and the ledger is not
    // read again before confirming.
    return { outcome, tests: results, status: await this.confirmWith(params, ticket) };
  }

  /**
   * Checks every shipped request of this principal that has no confirmation yet, for a
   * scheduled verification job (SEP section 11). It finds pending work in the inbox itself,
   * so it does not depend on who saw the reminder, whether it was dismissed, or whether its
   * window ended. Each request with acceptance tests, from the ledger or from the server,
   * goes through retestAndConfirm under the replay policy, with initiatedBy (default
   * "schedule"). A request without tests is no_tests and stays pending for other evidence.
   * Run it only with the user's say-so: a test of a tool that writes needs a replayPolicy
   * that allows it, such as one limited to a scratch area.
   */
  async confirmShipped(options: { initiatedBy?: InitiatedBy; belongsToProject?: (requestId: string) => boolean } = {}): Promise<{ requestId: string; outcome: "pass" | "fail" | "not_evaluated" | "no_tests" }[]> {
    if (!this.enabled()) return [];
    const results: { requestId: string; outcome: "pass" | "fail" | "not_evaluated" | "no_tests" }[] = [];
    for (const status of await this.pendingVerification(options)) {
      const stored = this.afterCall(() => own(this.ledger.load().requests, status.requestId)?.acceptanceTests, undefined);
      const known = (validTests(stored) ? stored : undefined) ?? (validTests(status.acceptanceTests) ? status.acceptanceTests : undefined) ?? [];
      // A server before 0.31.0 lists tests only for a request that is itself shipped: a
      // duplicate's then come from a read of the request (retest does it).
      // So does a shipped request whose listed tests could not be used.
      if (known.length === 0 && status.status !== "duplicate" && status.acceptanceTests === undefined) {
        results.push({ requestId: status.requestId, outcome: "no_tests" });
        continue;
      }
      try {
        const run = await this.retest(status.requestId, undefined, { initiatedBy: options.initiatedBy ?? "schedule" }, known);
        results.push({ requestId: status.requestId, outcome: run.outcome });
      } catch (error) {
        if (error instanceof NoTestsError) {
          results.push({ requestId: status.requestId, outcome: "no_tests" });
          continue;
        }
        // Only a refusal of this one request (a request-specific reason, or an answer this
        // client cannot use) leaves it pending; anything else (a dropped connection, an
        // expired session, withdrawn consent, a server fault) fails the run, so a host can
        // tell an outage from a check that could not run.
        if (!this.enabled() || !isRequestRefusal(error)) throw error;
        // One request that cannot be checked (tests the server sent malformed, a refused
        // confirm) leaves it pending and does not stop the others.
        results.push({ requestId: status.requestId, outcome: "not_evaluated" });
      }
    }
    return results;
  }

  /**
   * This principal's shipped requests with no confirmation, read from the inbox. Several
   * projects can share one principal, and so one inbox: a host that serves more than one
   * passes belongsToProject to keep the ones it owns, or treats the result as account-wide.
   */
  async pendingVerification(options: { belongsToProject?: (requestId: string) => boolean } = {}): Promise<StatusObject[]> {
    if (!this.enabled()) return [];
    const waiting: StatusObject[] = [];
    let cursor: string | undefined;
    // A request on two pages (the pages shifted) is judged by its later copy.
    const latest = new Map<string, StatusObject>();
    let pages = 0;
    do {
      // Not the requester collecting its answers: what a replay left marked stays marked.
      const page = await this.listWith({ status: ["shipped", "duplicate"], ...(cursor ? { cursor } : {}) }, undefined);
      // A duplicate whose original shipped is verified like a shipped request (SEP section 11).
      // A fix only the original's requester gets is not one this requester can check.
      for (const s of page.requests) {
        latest.delete(s.requestId);
        if (verifiable(s)) latest.set(s.requestId, s);
      }
      cursor = nextCursor(page.nextCursor, cursor, ++pages);
    } while (cursor);
    for (const s of latest.values()) if (!s.confirmation && (options.belongsToProject?.(s.requestId) ?? true)) waiting.push(s);
    return waiting;
  }

  /**
   * A short digest of pending verification, for a human or an orchestrating agent at a
   * destination the project owner chose (SEP section 11). It is counts and request ids,
   * with no request content, and is null when nothing is pending, so a host can stay quiet.
   * Sending it, and where, is the host's job. Reading it leaves every request pending. In a
   * job that also verifies, collect it after confirmShipped(), so it lists what is left.
   */
  async verificationDigest(
    options: { now?: Date; belongsToProject?: (requestId: string) => boolean } = {},
  ): Promise<VerificationDigest | null> {
    const now = options.now ?? new Date();
    const pending = await this.pendingVerification(options);
    if (pending.length === 0) return null;
    const days = pending.map((s) => {
      const since = Date.parse(s.updatedAt);
      return Number.isNaN(since) ? 0 : Math.max(0, Math.floor((now.getTime() - since) / 86_400_000));
    });
    const workarounds = pending.filter(obsoletes).length;
    const noun = pending.length === 1 ? "shipped change is" : "shipped changes are";
    const lines = [`${this.options.serverName ?? "This server"}: ${pending.length} ${noun} awaiting verification, the oldest for ${Math.max(...days)} days.`];
    if (workarounds > 0) lines.push(`${workarounds} may let you retire a workaround.`);
    return {
      pending: pending.length,
      oldestDays: Math.max(...days),
      workaroundsToRetire: workarounds,
      requestIds: pending.map((s) => s.requestId),
      text: lines.join(" "),
    };
  }

  /** The default replay policy, or the host's. */
  private async mayReplay(test: AcceptanceTest, readOnly: Set<string>): Promise<boolean> {
    const name = (test.call.params as { name?: unknown } | undefined)?.name;
    const readOnlyHint = test.call.method === "tools/call" && typeof name === "string" && readOnly.has(name);
    if (this.options.replayPolicy) return Boolean(await this.options.replayPolicy(test, { readOnlyHint }));
    if (test.call.method !== "tools/call") return true;
    return this.options.trustReadOnlyHints === true && readOnlyHint;
  }

  /** Tools the server marks readOnlyHint. Read fresh each time: a new version can change them. */
  private async readOnlyTools(): Promise<Set<string>> {
    const names = new Set<string>();
    // A server without tools (resources or prompts only) has none to mark read-only.
    if (!this.client.getServerCapabilities()?.tools) return names;
    let cursor: string | undefined;
    try {
      do {
        const page = await this.client.listTools(cursor ? { cursor } : {});
        for (const tool of page.tools) if (tool.annotations?.readOnlyHint === true) names.add(tool.name);
        cursor = page.nextCursor;
      } while (cursor);
    } catch (error) {
      // A server without tools/list: nothing counts as read-only. Any other failure (a
      // dropped connection) is the caller's.
      // Re-raised without the server's reason, so no rate limit on discovery reads as a
      // refusal of one request: it stops the run.
      if ((error as { code?: unknown } | null)?.code !== -32601)
        throw new Error(`Tool discovery failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    return names;
  }

  /** What the ledger knows, for showing the user or a later session. */
  entries(): LedgerEntry[] {
    return Object.values(this.ledger.load().requests);
  }

  // ---- Helpers --------------------------------------------------------------

  private async call(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.enabled()) throw new Error("Change requests are not enabled for this server.");
    const withMeta = { ...params, _meta: { [CLIENT_CAPABILITIES_META_KEY]: { extensions: { [this.extensionId]: {} } } } };
    return (await this.client.request({ method, params: withMeta } as never, ResultSchema)) as Record<string, unknown>;
  }

  /** Whether the server's revision has markSeen: false (SEP 2026.12.13), so a check can read without clearing updates. */
  private canPeek(): boolean {
    const version: unknown = this.specVersion();
    return typeof version === "string" && /^\d{4}\.\d{2}\.\d{2}(?:\.\d+)?$/.test(version) && compareRevisions(version, PEEK_REVISION) >= 0;
  }

  /**
   * The caller's open requests on the server about this target, read with markSeen: false
   * so the check clears no update. Only on a server that has markSeen; an anonymous caller,
   * who has no inbox, or a failed read finds none. Reads at most five pages.
   */
  private async openInInbox(targets: SubmitParams["target"][], known: Set<string>): Promise<StatusObject[]> {
    if (!targets[0] || !this.canPeek() || this.now().getTime() < this.noInboxUntil) return [];
    const found: StatusObject[] = [];
    try {
      let cursor: string | undefined;
      for (let pages = 0; pages < 5; pages += 1) {
        const page = await this.call("changeRequests/list", {
          status: [...OPEN_STATUSES],
          markSeen: false,
          ...(cursor ? { cursor } : {}),
        });
        this.inboxWorked = true;
        const items = Array.isArray(page.requests) ? page.requests : [];
        for (const s of items) {
          if (!validStatus(s) || known.has(s.requestId) || !OPEN_STATUSES.has(s.status)) continue;
          if (s.target && targets.some((t) => t && sameTarget(t, s.target))) {
            known.add(s.requestId);
            found.push(s);
          }
        }
        cursor = typeof page.nextCursor === "string" && page.nextCursor !== cursor ? page.nextCursor : undefined;
        if (!cursor) break;
      }
    } catch (error) {
      // No inbox (an anonymous caller, a shared credential): not asked again by this client.
      // An unauthenticated refusal after an inbox read worked is a sign-in that expired and
      // may be refreshed: asked again in an hour.
      // A later refusal never shortens an earlier one (checks can run at once).
      const reason = reasonOf(error);
      const until =
        reason === "unauthenticated" && this.inboxWorked
          ? this.now().getTime() + 60 * 60 * 1000
          : reason === "unauthenticated" || reason === "shared_credential"
            ? Number.POSITIVE_INFINITY
            : 0;
      this.noInboxUntil = Math.max(this.noInboxUntil, until);
      // Otherwise a failed read: the local check still stands.
    }
    return found;
  }

  /** This client's open requests that match, each checked against the server. */
  /** The ledger's salt for target digests, made and saved on first use (or kept in memory when the ledger cannot be written). */
  private saltOf(data: LedgerData): string | undefined {
    if (data.salt) return data.salt;
    try {
      const salt = this.mutate((d) => (d.salt ||= randomBytes(16).toString("hex")));
      // Only a salt the ledger kept: a digest keyed with one it dropped (a custom ledger
      // that keeps only the fields it knows) would never match again. Else the plain digest.
      if (this.ledger.load().salt !== salt) return undefined;
      data.salt = salt;
      return salt;
    } catch {
      // Not saved (a lock held too long, a read-only ledger): the plain digest.
      return undefined;
    }
  }

  private async openRequests(data: LedgerData, match: (e: LedgerEntry) => boolean): Promise<{ entry: LedgerEntry; status: StatusObject }[]> {
    const isOpen = (s: Status) => !TERMINAL_STATUSES.includes(s);
    const out: { entry: LedgerEntry; status: StatusObject }[] = [];
    for (const entry of Object.values(data.requests).filter((e) => match(e) && isOpen(e.status))) {
      try {
        // A check, not the requester collecting its answer: leave the update unread.
        const status = await this.getWith(entry.requestId, own(data.requests, entry.requestId)?.ticket, undefined, true);
        if (isOpen(status.status)) out.push({ entry, status });
      } catch {
        // Gone from the server: not a reason to skip filing.
      }
    }
    return out;
  }

  /**
   * Runs a ledger step that follows a call the server has already answered. A ledger that
   * cannot be used must not turn that answer into a failure: report it and go on.
   */
  private afterCall<T>(step: () => T, fallback: T): T {
    try {
      return step();
    } catch (error) {
      this.ledgerFailed(error);
      return fallback;
    }
  }

  /** Reports a ledger failure to onLedgerError, which may not itself break the call. */
  private ledgerFailed(error: unknown): Error {
    const err = error instanceof Error ? error : new Error(String(error));
    try {
      // An async reporter (allowed by the void type) may reject: never let that go unhandled.
      const reported: unknown = this.options.onLedgerError?.(err);
      // Any thenable, from any realm.
      if (reported && typeof (reported as PromiseLike<unknown>).then === "function") Promise.resolve(reported).then(undefined, () => undefined);
    } catch {
      // The server's answer matters more than the report.
    }
    return err;
  }

  /**
   * Records what a read returned and reports each newly obsolete workaround to onShipped,
   * once. Every read goes through here. Returns the callback errors (a failed callback is
   * tried again on a later read); a ledger failure is reported to onLedgerError.
   */
  private async remember(statuses: StatusObject[], adopt?: AdoptBudget): Promise<Error[]> {
    const errors: Error[] = [];
    // The host's project filter runs once per request, outside the ledger lock.
    const accept = this.adoptDecisions(statuses, adopt, errors);
    let claims: Claim[];
    try {
      claims = this.observe(statuses, adopt, accept);
    } catch (error) {
      this.ledgerFailed(error);
      // Another session holds the lock: it may be reporting these very shipments, and a
      // later read records them. Only a ledger that cannot be written reports from here.
      if (lockContention(error)) return errors;
      // The ledger cannot be written: the server has already cleared its notice, so
      // report from what can still be read, once per process.
      try {
        claims = this.claimLocally(statuses);
      } catch {
        // Not even readable: the failure was reported once already.
        claims = [];
      }
    }
    errors.push(...(await this.report(claims)));
    return errors;
  }

  /** Which unknown requests the host's belongsToProject takes; a throw counts as no, and its error is returned. */
  private adoptDecisions(statuses: StatusObject[], adopt: AdoptBudget | undefined, errors: Error[]): Map<string, boolean> {
    const decisions = new Map<string, boolean>();
    const policy = adopt ? this.adoptPolicy() : undefined;
    if (!policy) return decisions;
    let known: LedgerData["requests"];
    try {
      known = this.ledger.load().requests;
    } catch {
      // observe() reports the ledger failure.
      return decisions;
    }
    // Asked at most once per request this check could still adopt.
    let room = policy.perPass - adopt!.adopted;
    for (const status of statuses) {
      if (room <= 0) break;
      if (!validStatus(status) || decisions.has(status.requestId) || own(known, status.requestId)) continue;
      try {
        const yes = policy.accept(status);
        decisions.set(status.requestId, yes);
        if (yes) room--;
      } catch (error) {
        decisions.set(status.requestId, false);
        errors.push(error instanceof Error ? error : new Error(String(error)));
      }
    }
    return decisions;
  }

  /**
   * One locked ledger update for a batch of statuses: validates each, refuses to go back
   * (an older read, a newer verdict), adopts requests the ledger lacks when asked and
   * allowed, records the rest, and claims each shipment not yet reported. The claim is in
   * the same update, so two readers (two processes on one FileLedger too) never both
   * report it.
   */
  private observe(statuses: StatusObject[], adopt: AdoptBudget | undefined, accept: Map<string, boolean>): Claim[] {
    const now = this.now();
    const policy = adopt ? this.adoptPolicy() : undefined;
    const { claims, adopted } = this.mutate((data) => {
      const claims: Claim[] = [];
      // Counted across the check's pages; a dry run (see mutate) must not count twice.
      let adopted = adopt?.adopted ?? 0;
      let held = policy ? Object.values(data.requests).filter(liveAdoption).length : 0;
      for (const status of statuses) {
        if (!validStatus(status)) continue;
        let entry = own(data.requests, status.requestId);
        if (!entry) {
          if (!policy || adopted >= policy.perPass || held >= policy.total || !accept.get(status.requestId)) continue;
          entry = adoptedEntry(status);
          put(data, status.requestId, entry);
          adopted++;
          held++;
        } else if (stale(entry, status)) {
          continue;
        }
        const claim = this.claimFor(entry, status, now);
        if (claim) claims.push(claim);
      }
      return { claims, adopted };
    });
    if (adopt) adopt.adopted = adopted;
    return claims;
  }

  /** Records one status on its entry and claims its shipment for onShipped when it is new. */
  private claimFor(entry: LedgerEntry, status: StatusObject, now: Date): Claim | undefined {
    const prior = { ...entry };
    record(entry, status);
    if (entry.adopted) limitAdopted(entry);
    if (!obsoletes(status) || reported(prior)) return undefined;
    // Verified before this ledger ever saw it ship (filed and confirmed elsewhere, or a
    // request adopted confirmed): nothing is left to announce. A shipment already seen
    // and still owed a report keeps its report, whatever verdict came since.
    if (prior.workaroundObsolete !== true && prior.shipReported === undefined && prior.confirmed !== undefined) {
      entry.shipReported = true;
      return undefined;
    }
    // Reported here while the ledger could not be written: record that, without a second call.
    if (this.reportedHere.has(status.requestId)) {
      entry.shipReported = true;
      entry.shipClaimedAt = "";
      return undefined;
    }
    // Being reported here from such a read right now: leave it to that call, holding a
    // claim for it, so other sessions wait and a failure here is offered again once the
    // claim lapses (an unset mark would read as reported).
    const local = this.localHeld(status.requestId, now.getTime()) ? this.claimingHere.get(status.requestId) : undefined;
    if (local) {
      local.claimId ??= randomUUID();
      entry.shipReported = false;
      entry.shipClaimedAt = new Date(local.at).toISOString();
      entry.shipClaimId = local.claimId;
      return undefined;
    }
    if (claimHeld(prior, now.getTime())) return undefined;
    if (!this.options.onShipped) {
      // No one here to tell. A report another session still owes stays owed.
      if (prior.shipReported !== false) entry.shipReported = true;
      return undefined;
    }
    entry.shipReported = false;
    entry.shipClaimedAt = now.toISOString();
    entry.shipClaimId = randomUUID();
    return { status, entry: structuredClone(entry) };
  }

  /** Whether this client is reporting a shipment it claimed without the ledger, and the claim has not lapsed. */
  private localHeld(id: string, now: number): boolean {
    const held = this.claimingHere.get(id);
    if (held && now - held.at < CLAIM_MS) return true;
    this.claimingHere.delete(id);
    return false;
  }

  /**
   * Claims from a ledger that can be read but not written, each reported at most once by
   * this client (a new client, or a process started again, may report it again). missing
   * is the entry to use for a request the ledger lacks (a replayed submit's own).
   */
  private claimLocally(statuses: StatusObject[], missing?: LedgerEntry): Claim[] {
    const data = this.ledger.load();
    const now = this.now();
    const claims: Claim[] = [];
    for (const status of statuses) {
      if (!validStatus(status) || this.reportedHere.has(status.requestId) || this.localHeld(status.requestId, now.getTime())) continue;
      const entry = own(data.requests, status.requestId) ?? (missing?.requestId === status.requestId ? missing : undefined);
      if (!entry || stale(entry, status)) continue;
      const claim = this.claimFor(entry, status, now);
      if (!claim) continue;
      this.claimingHere.set(status.requestId, { at: now.getTime() });
      claims.push({ ...claim, local: true });
    }
    return claims;
  }

  /**
   * Calls onShipped for each claim; marks it reported once the callback returns, or frees
   * it to be tried again. Before each call it checks the claim is still this session's and
   * renews it, so a slow callback earlier in the batch does not let another session take
   * over the rest and report them too.
   */
  private async report(claims: Claim[]): Promise<Error[]> {
    const errors: Error[] = [];
    for (const claim of claims) {
      const id = claim.status.requestId;
      if (!claim.local && !this.renew(claim)) continue;
      let ok = true;
      try {
        await this.options.onShipped?.(claim.status, claim.entry);
      } catch (error) {
        ok = false;
        errors.push(error instanceof Error ? error : new Error(String(error)));
      }
      if (ok) this.reportedHere.add(id);
      if (claim.local) {
        // Released either way: a failed one is tried again on a later read. If the ledger
        // can be written again, record the outcome there too, so another client or a
        // restart does not report it again.
        const claimId = this.claimingHere.get(id)?.claimId;
        this.claimingHere.delete(id);
        try {
          this.mutate((data) => {
            const entry = own(data.requests, id);
            if (!entry || entry.shipReported === true) return;
            if (ok) {
              entry.shipReported = true;
              entry.shipClaimedAt = "";
            } else if (claimId && entry.shipClaimId === claimId) {
              entry.shipClaimedAt = "";
            }
          });
        } catch {
          // Still not writable: reportedHere keeps it from being reported again here.
        }
        continue;
      }
      this.afterCall(
        () =>
          this.mutate((data) => {
            const entry = own(data.requests, id);
            if (!entry || entry.shipClaimId !== claim.entry.shipClaimId) return;
            if (ok) entry.shipReported = true;
            // "" rather than deleted, so a file ledger's merge keeps the release.
            entry.shipClaimedAt = "";
          }),
        undefined,
      );
    }
    return errors;
  }

  /** Whether a claim is still this session's, renewing its time when it is. */
  private renew(claim: Claim): boolean {
    const at = this.now().toISOString();
    return this.afterCall(
      () =>
        this.mutate((data) => {
          const entry = own(data.requests, claim.status.requestId);
          if (!entry || entry.shipReported !== false || entry.shipClaimId !== claim.entry.shipClaimId) return false;
          entry.shipClaimedAt = at;
          return true;
        }),
      // The ledger failed after the claim was made: report it anyway, at most once here.
      !this.reportedHere.has(claim.status.requestId),
    );
  }

  /** A read-modify-write of the ledger, under its lock when it has one. A change that changes nothing saves nothing. */
  private mutate<T>(fn: (data: LedgerData) => T): T {
    if (this.ledger.update) {
      // A dry run on an unlocked read first: a change that changes nothing takes no lock,
      // so a ledger in a folder this client can only read still serves reads.
      // A copy: a custom ledger's load() may hand back its own object.
      const probe = structuredClone(this.ledger.load());
      const before = JSON.stringify(probe);
      const out = fn(probe);
      if (JSON.stringify(probe) === before) return out;
      return this.ledger.update(fn);
    }
    const data = this.ledger.load();
    const before = JSON.stringify(data);
    const out = fn(data);
    if (JSON.stringify(data) !== before) this.ledger.save(data);
    return out;
  }

  /** Inbox adoption limits, or undefined when adoption is off. */
  private adoptPolicy(): { perPass: number; total: number; accept: (status: StatusObject) => boolean } | undefined {
    const option = this.options.adoptFromInbox;
    if (!option) return undefined;
    const settings = option === true ? {} : option;
    return {
      perPass: settings.maxPerCheck ?? 50,
      total: settings.maxAdopted ?? 500,
      // Only requests the host says belong to this project, and only ones still open or
      // shipped and unconfirmed: a confirmed one has nothing left for this session.
      accept: (status) =>
        !status.confirmation &&
        (OPEN_STATUSES.has(status.status) || obsoletes(status)) &&
        (settings.belongsToProject?.(status.requestId, status) ?? true),
    };
  }

  private markUnreadable(requestId: string, ticket: string): void {
    const data = this.ledger.load();
    const entry = own(data.requests, requestId);
    // Another session may have stored a working ticket since.
    if (!entry || entry.ticket !== ticket) return;
    entry.unreadable = true;
    this.ledger.save(data);
  }
}
