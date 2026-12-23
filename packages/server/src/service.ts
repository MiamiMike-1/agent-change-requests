import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { ChangeRequestError } from "./errors.js";
import { canTransition, isTerminal } from "./lifecycle.js";
import { computeScorecard, computeServerScorecard, type Scorecard, type ScorecardOptions, type ServerScorecard, type ServerScorecardOptions } from "./scorecard.js";
import { decodeCursor, encodeCursor, isChangeFeedStore, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, type ChangeFeedStore, type ChangeRequestStore, type DuplicateLink, type LinkResult, CLOSED_TO_MERGES } from "./store.js";
import { LIMITS, pickImpact, pickTarget, stableJson, validateChange, validateConfirmTests, validateListQuery, validateSubmit } from "./validate.js";
import { compareVersions as defaultCompareVersions, type CompareVersions } from "./versions.js";
import {
  EVIDENCE,
  INITIATED_BY,
  KINDS,
  type About,
  type ChangeEntry,
  type ChangeEvent,
  type ChangeRecord,
  type ChangesPage,
  type ChangesQuery,
  type ChangeType,
  type ChangeRequestRecord,
  type SubmitInput,
  type Evidence,
  type InitiatedBy,
  type RequesterRelationship,
  type Kind,
  type ListQuery,
  type OriginalOutcome,
  type Page,
  type Resolution,
  type Stage,
  type Status,
  type StatusObject,
  type SubmitResult,
  type Target,
  type TestOutcome,
  type UpstreamLink,
  isChangeRequestsName,
} from "./types.js";

/**
 * Shortest idempotencyKey accepted from callers that cannot be told apart (anonymous
 * callers and shared credentials): a random UUID has 36 characters (SEP section 3).
 */
export const MIN_SHARED_KEY_LENGTH = 32;

/** The tool names this package registers. */
export const EXTENSION_TOOL_NAMES = [
  "change_requests_submit",
  "change_requests_list",
  "change_requests_get",
  "change_requests_withdraw",
  "change_requests_confirm",
  "change_requests_scorecard",
  "whats_new",
] as const;

/**
 * The registered tools whose behavior this extension defines, so a request that targets one
 * is about the spec. whats_new is left out: it serves the server's own changes feed, and a
 * problem with what the feed says belongs to the server, not to the extension's maintainers.
 */
export const SPEC_TOOL_NAMES: readonly string[] = EXTENSION_TOOL_NAMES.filter((name) => name.startsWith("change_requests_"));

/**
 * The principal stored on requests from anonymous callers. They share it, so the
 * daily cap is shared and demand counts all anonymous callers as one. A real
 * principal with this value is refused.
 */
export const ANONYMOUS_PRINCIPAL = "acr:anonymous";

/**
 * How far a duplicate chain is followed. Chains grow one step each time a survivor is
 * merged on, so they stay short in practice; this only stops a loop left in the data.
 */
const MAX_CHAIN = 1000;

/** How many merged requests one request's demand and inbox updates reach, at most. */
const MAX_TREE = 10000;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface ServiceOptions {
  store: ChangeRequestStore;
  /** Kinds this server accepts. Default: all four. */
  kinds?: readonly Kind[];
  /** Whether the server stores acceptance tests. Default true. */
  acceptanceTests?: boolean;
  /** Most requests one principal may submit in 24 hours. Default 20. 0 turns the cap off. */
  dailyCap?: number;
  /**
   * Return true for a principal that the server knows is shared by unrelated users
   * (for example one API key used by many agents). Such a principal gets no update
   * notice and no inbox, as SEP section 7 requires.
   */
  isSharedCredential?: (principal: string) => boolean;
  /** Called after every change, for notifications or MCP Events. Errors are swallowed. */
  onEvent?: (event: ChangeEvent) => void | Promise<void>;
  /**
   * Accept requests from callers with no authenticated principal (SEP section 3).
   * Each gets a ticket that reads that one request. No inbox, no notice, no
   * confirmation. Default false: leave it off unless you have another abuse control.
   */
  anonymous?: boolean;
  /** Most requests all anonymous callers together may submit in 24 hours. Default 50. 0 turns the cap off. */
  anonymousDailyCap?: number;
  /**
   * Where the changes feed (SEP section 12) is kept. Default: the store, when it
   * implements ChangeFeedStore (MemoryStore and SqliteStore do).
   */
  feed?: ChangeFeedStore;
  /** Set false to turn the changes feed off even when the store supports it. */
  changes?: boolean;
  /**
   * The newest version the changes feed may show. Entries past it are hidden from every
   * caller, and all are while it returns null. A maintainers' endpoint uses it so that a
   * revision still being published is not shown in part (SEP section 1).
   */
  feedCeiling?: () => string | null;
  /** The server's current version, returned by changes(). Default: the newest version in the feed. */
  currentVersion?: string | (() => string);
  /** Orders versions for sinceVersion. Default: semantic versions. */
  compareVersions?: CompareVersions;
  /** Extra target names that mark a request as about the spec. */
  specTargets?: readonly string[];
  /**
   * Who controls a principal relative to this server, for the scorecard's breakdown (SEP
   * section 13): "operator_controlled" for the operator's own agents, including a sole
   * owner's, "independently_controlled" for outside requesters, "unknown" when the server
   * cannot tell. Default: unknown for everyone. It may return a promise, for a server
   * whose roles live in a database; it is asked once per principal for each scorecard,
   * and a lookup that fails counts as "unknown".
   */
  requesterRelationship?: (principal: string) => RequesterRelationship | Promise<RequesterRelationship>;
  /**
   * Deprecated: use requesterRelationship. True marks a principal operator_controlled;
   * anything else stays unknown.
   */
  isOperatorPrincipal?: (principal: string) => boolean;
  /**
   * Days after a request goes live during which the server reminds its requester to
   * confirm it (SEP section 7). The reminder starts once the requester has read the
   * shipped request and stops on confirmation, on dismissal, or after this many days.
   * Default 30. 0 turns the reminder off.
   */
  confirmReminderDays?: number;
  /**
   * How often the reminder to confirm appears, in hours. Once a result has carried it,
   * later results leave it out for this long, unless another request becomes due.
   * Default 24. 0 puts it on every result.
   */
  confirmReminderEveryHours?: number;
  /** Clock and id hooks, for tests. */
  now?: () => Date;
  newId?: () => string;
}

export interface TransitionInput {
  status: Status;
  message?: string;
  resolution?: Resolution;
  duplicateOf?: string;
  /** Server version the change is live in. Recommended when shipping. */
  version?: string;
  /** When the change happened, if not now. */
  at?: string;
}

export interface ConfirmInput {
  requestId: string;
  outcome: "pass" | "fail";
  evidence?: Evidence;
  initiatedBy?: InitiatedBy;
  testedVersion?: string;
  tests?: { index: number; outcome: TestOutcome }[];
  note?: string;
  adopted?: boolean;
  /**
   * For a request filed without an authenticated principal: the ticket submit returned.
   * It confirms that one request and carries no identity (SEP sections 3 and 11).
   */
  ticket?: string;
}

/** The most confirmations one ticket may record for its request. The latest one counts. */
const MAX_TICKET_CONFIRMATIONS = 10;

function defaultId(): string {
  return `crq_${randomBytes(8).toString("hex")}`;
}

function newTicket(): string {
  return `crt_${randomBytes(16).toString("hex")}`;
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Input for publishChange: one entry of the changes feed. */
export interface PublishChangeInput {
  version: string;
  type: ChangeType;
  summary: string;
  /** Required true for a change that can break a call that worked before. Always true for removed. */
  breaking?: boolean;
  changed?: ChangeEntry["changed"];
  changelogUri?: string;
  /** For deprecated entries: the earliest date (YYYY-MM-DD) the target may be removed. */
  removeAfter?: string;
  /** Default now. */
  publishedAt?: string;
  /**
   * all (default): every caller sees it. requester: only the owners of
   * changeRequestIds and the principals in releasedTo see it.
   */
  availability?: "all" | "requester";
  releasedTo?: string[];
  /** Requests this change resolved. Each owner sees its own ids, and no one else's. */
  changeRequestIds?: string[];
}

/**
 * Counts for the notice: unread request updates, shipped requests read but not yet
 * confirmed, and unread breaking or deprecated changes.
 */
export interface NoticeCounts {
  updates: number;
  unconfirmed: number;
  changes: number;
}

/**
 * The extension's server side, independent of transport. The MCP adapter in "./mcp"
 * calls the caller-facing methods. The builder side (triage, CI, release scripts)
 * calls transition and recordStage.
 */
export class ChangeRequestService {
  readonly kinds: readonly Kind[];
  readonly acceptanceTests: boolean;
  /** Whether callers without an authenticated principal may submit. */
  readonly anonymous: boolean;
  private readonly store: ChangeRequestStore;
  private readonly feed: ChangeFeedStore | undefined;
  private readonly anonymousDailyCap: number;
  private readonly currentVersionOption: ServiceOptions["currentVersion"];
  private readonly feedCeiling: ServiceOptions["feedCeiling"];
  /** For a view made by withFeedCeiling, the service it reads through. */
  readonly viewOf?: ChangeRequestService;
  private readonly compare: CompareVersions;
  private readonly dailyCap: number;
  private readonly isShared: (principal: string) => boolean;
  private readonly requesterRelationship: ((principal: string) => RequesterRelationship | Promise<RequesterRelationship>) | undefined;
  private readonly confirmReminderDays: number;
  private readonly confirmReminderEveryHours: number;
  private readonly onEvent?: (event: ChangeEvent) => void | Promise<void>;
  private readonly listeners = new Set<(event: ChangeEvent) => void | Promise<void>>();
  private readonly specTargets: Set<string>;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(options: ServiceOptions) {
    this.store = options.store;
    this.kinds = options.kinds ?? KINDS;
    if (this.kinds.length === 0) throw new Error("A server must accept at least one kind.");
    this.acceptanceTests = options.acceptanceTests ?? true;
    this.dailyCap = options.dailyCap ?? 20;
    this.anonymous = options.anonymous ?? false;
    this.anonymousDailyCap = options.anonymousDailyCap ?? 50;
    if (options.changes !== false) {
      const feed = options.feed ?? (isChangeFeedStore(options.store) ? options.store : undefined);
      if (feed) this.feed = feed;
    }
    this.currentVersionOption = options.currentVersion;
    this.feedCeiling = options.feedCeiling;
    this.compare = options.compareVersions ?? defaultCompareVersions;
    this.isShared = options.isSharedCredential ?? (() => false);
    const isOperator = options.isOperatorPrincipal;
    this.requesterRelationship =
      options.requesterRelationship ?? (isOperator ? (p) => (isOperator(p) ? "operator_controlled" : "unknown") : undefined);
    const days = options.confirmReminderDays ?? 30;
    if (typeof days !== "number" || !Number.isFinite(days) || days < 0) {
      throw new TypeError("confirmReminderDays must be a number of days, 0 or more.");
    }
    this.confirmReminderDays = days;
    const every = options.confirmReminderEveryHours ?? 24;
    if (typeof every !== "number" || !Number.isFinite(every) || every < 0) {
      throw new TypeError("confirmReminderEveryHours must be a number of hours, 0 or more.");
    }
    this.confirmReminderEveryHours = every;
    if (options.onEvent) this.onEvent = options.onEvent;
    this.specTargets = new Set([...SPEC_TOOL_NAMES, ...(options.specTargets ?? [])]);
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? defaultId;
  }

  // ---- Caller side -------------------------------------------------------

  /**
   * False only when the store says it loses its requests when the process ends
   * (ChangeRequestStore.persistent). installChangeRequests() uses it to ask for policyUri.
   */
  get keepsContent(): boolean {
    return this.store.persistent !== false;
  }

  /** The store object, so a setup warning about it is given once however often the service is installed. */
  get storeIdentity(): object {
    return this.store;
  }

  /** Whether this service answers changes() (SEP section 12). */
  get changesEnabled(): boolean {
    return this.feed !== undefined;
  }

  async submit(principal: string | null | undefined, input: unknown): Promise<SubmitResult> {
    const anonymous = !principal && this.anonymous;
    const who = anonymous ? ANONYMOUS_PRINCIPAL : this.requirePrincipal(principal);
    const params = validateSubmit(input, { kinds: this.kinds, acceptanceTests: this.acceptanceTests });
    // Anonymous callers and shared credentials cannot be told apart, so a key is all that
    // separates one caller's request from another's (SEP section 3).
    const indistinct = anonymous || this.isShared(who);
    // Counted in Unicode code points; whitespace is refused so a short key cannot be padded.
    if (indistinct && ([...params.idempotencyKey].length < MIN_SHARED_KEY_LENGTH || /\s/u.test(params.idempotencyKey))) {
      throw new ChangeRequestError(
        "invalid_params",
        `Without a principal of your own (anonymous, or a shared credential), idempotencyKey must be at least ${MIN_SHARED_KEY_LENGTH} characters, random and without spaces, such as a UUID, so no one else can guess it.`,
      );
    }

    const existing = await this.store.findByIdempotencyKey(who, params.idempotencyKey);
    if (existing) return this.replay(existing, params, indistinct);

    const now = this.now();
    const cap = anonymous ? this.anonymousDailyCap : this.dailyCap;
    const since = new Date(now.getTime() - DAY_MS).toISOString();
    const capped = async (): Promise<never> => {
      const oldest = await this.store.oldestSubmittedSince(who, since);
      const retryAfterMs = oldest ? Math.max(Date.parse(oldest) + DAY_MS - now.getTime(), 0) : DAY_MS;
      throw new ChangeRequestError(
        "rate_limited",
        `At most ${cap} change requests a day${anonymous ? " from anonymous callers" : ""}. Try again later.`,
        { retryAfterMs },
      );
    };
    // A store that can check and insert in one step does both at the insert below. Any
    // other store is checked here, so concurrent submits can pass the cap by a few.
    const atomicCap = cap > 0 && typeof this.store.insertWithinCap === "function";
    if (cap > 0 && !atomicCap && (await this.store.countSubmittedSince(who, since)) >= cap) await capped();

    const at = now.toISOString();
    const requestId = this.newId();
    const firstResult: SubmitResult = { requestId, status: "received", duplicateOf: null, demand: 1 };
    const ticket = anonymous ? newTicket() : undefined;
    if (ticket) firstResult.ticket = ticket;
    const record: ChangeRequestRecord = {
      requestId,
      principal: who,
      idempotencyKey: params.idempotencyKey,
      kind: params.kind,
      title: params.title,
      description: params.description,
      origin: params.origin ?? "agent",
      about: params.about ?? this.inferAbout(params.target),
      status: "received",
      demandFrom: [who],
      confirmations: [],
      stages: { requested: at },
      approximate: [],
      unread: false,
      pickedUp: false,
      firstResult,
      revision: 1,
      createdAt: at,
      updatedAt: at,
    };
    if (params.target) record.target = pickTarget(params.target);
    if (params.context) record.context = params.context;
    if (params.failureMode !== undefined) record.failureMode = params.failureMode;
    if (params.impact) record.impact = pickImpact(params.impact);
    if (params.acceptanceTests) record.acceptanceTests = params.acceptanceTests;
    if (params.relayedBy) record.relayedBy = params.relayedBy;
    if (ticket) {
      record.anonymous = true;
      record.ticket = ticket;
    }

    let inserted = true;
    try {
      if (atomicCap) inserted = await this.store.insertWithinCap!(record, since, cap);
      else await this.store.insert(record);
    } catch (error) {
      // A concurrent submit with the same key won the race: return its answer.
      const raced = await this.store.findByIdempotencyKey(who, params.idempotencyKey);
      if (raced) return this.replay(raced, params, indistinct);
      throw error;
    }
    if (!inserted) {
      // The same key may have taken the last slot a moment ago: answer as for a retry.
      const raced = await this.store.findByIdempotencyKey(who, params.idempotencyKey);
      if (raced) return this.replay(raced, params, indistinct);
      await capped();
    }
    await this.emit({ type: "submitted", requestId, principal: who, status: "received", at });
    return { ...record.firstResult };
  }

  /**
   * The answer to a repeated idempotency key. Anonymous callers share one principal, so a
   * key alone does not show that a retry comes from the caller who filed. The first result
   * carries that caller's ticket, so it goes only to someone who sends the whole request
   * again: every field, not only its words. relayedBy is left out: it is a label, not part
   * of the request, and a relay whose operator changed it must still be able to retry.
   * A retry that leaves out `about` is compared with what this version infers, or with
   * what versions before 0.21.0 inferred, so a request stored then still gets its ticket.
   * An about the first caller sent that neither would infer must be sent again.
   */
  private replay(existing: ChangeRequestRecord, params: SubmitInput, indistinct: boolean): SubmitResult {
    if (indistinct) {
      const sent = stableJson([
        params.kind, params.title, params.description, params.origin ?? "agent", params.about ?? this.retryAbout(params.target, existing.about),
        params.target ? pickTarget(params.target) : null, params.context ?? null, params.failureMode ?? null,
        params.impact ? pickImpact(params.impact) : null, params.acceptanceTests ?? null,
      ]);
      const stored = stableJson([
        existing.kind, existing.title, existing.description, existing.origin ?? "agent", existing.about,
        existing.target ? pickTarget(existing.target) : null, existing.context ?? null, existing.failureMode ?? null,
        existing.impact ? pickImpact(existing.impact) : null, existing.acceptanceTests ?? null,
      ]);
      if (sent !== stored) {
        throw new ChangeRequestError("invalid_params", "This idempotency key was used for a different request. Send a new key.");
      }
    }
    return { ...existing.firstResult, replayed: true };
  }

  /**
   * Reads one of the caller's own requests and clears its update, unless markSeen is
   * false (SEP section 7). With a ticket, reads the one anonymous request the ticket was
   * issued for, whoever calls.
   */
  async get(principal: string | null | undefined, requestId: string, ticket?: string, options: { markSeen?: unknown } = {}): Promise<StatusObject> {
    const markSeen = markSeenOption(options.markSeen);
    if (ticket !== undefined) return this.getByTicket(requestId, ticket);
    const who = this.requireInbox(principal);
    const record = await this.ownRecord(who, requestId);
    const links = await this.readLinks([record]);
    if (markSeen) await this.markSeen([record], links.survivor);
    return this.buildStatus(record, { submitted: true }, links.demand.get(record.requestId) ?? 1, links.original.get(record.requestId));
  }

  /** The caller's inbox. Reading a page clears the updates of the requests on it. */
  async list(principal: string | null | undefined, query: unknown = {}): Promise<Page<StatusObject>> {
    const who = this.requireInbox(principal);
    // markSeen: false reads the inbox and leaves every update unread (SEP section 7).
    let markSeen = true;
    if (query && typeof query === "object" && !Array.isArray(query) && "markSeen" in query) {
      const { markSeen: raw, ...rest } = query as Record<string, unknown>;
      markSeen = markSeenOption(raw);
      query = rest;
    }
    const page = await this.store.list(who, validateListQuery(query));
    const links = await this.readLinks(page.items);
    if (markSeen) await this.markSeen(page.items, links.survivor);
    const result: Page<StatusObject> = {
      items: page.items.map((r) => this.buildStatus(r, {}, links.demand.get(r.requestId) ?? 1, links.original.get(r.requestId))),
    };
    if (page.nextCursor) result.nextCursor = page.nextCursor;
    return result;
  }

  async withdraw(principal: string | null | undefined, requestId: string): Promise<StatusObject> {
    const who = this.requireInbox(principal);
    const at = this.now().toISOString();
    // Read before the write, so a failed read cannot fail a withdrawal that was saved.
    const before = typeof requestId === "string" ? await this.store.get(requestId) : null;
    const links = before && before.principal === who ? await this.readLinks([before]) : undefined;
    const record = await this.mutate(requestId, (r) => {
      this.assertOwner(who, r);
      if (isTerminal(r.status)) {
        throw new ChangeRequestError("terminal_status", `This request is already ${r.status}.`);
      }
      r.status = "withdrawn";
      r.updatedAt = at;
      r.unread = false;
    });
    await this.emit({ type: "withdrawn", requestId, principal: who, status: "withdrawn", at });
    await this.notifyDuplicates(record.requestId, at);
    return this.buildStatus(record, {}, links?.demand.get(record.requestId) ?? 1, undefined);
  }

  async confirm(principal: string | null | undefined, input: ConfirmInput): Promise<StatusObject> {
    const byTicket = input.ticket !== undefined;
    if (byTicket && typeof input.ticket !== "string") {
      throw new ChangeRequestError("invalid_params", "ticket must be a string.");
    }
    const who = byTicket ? ANONYMOUS_PRINCIPAL : this.requireInbox(principal);
    if (input.outcome !== "pass" && input.outcome !== "fail") {
      throw new ChangeRequestError("invalid_params", "outcome must be pass or fail.");
    }
    if (input.note !== undefined && (typeof input.note !== "string" || input.note.length > LIMITS.note)) {
      throw new ChangeRequestError("invalid_params", `note must be a string of at most ${LIMITS.note} characters.`);
    }
    if (input.adopted !== undefined && typeof input.adopted !== "boolean") {
      throw new ChangeRequestError("invalid_params", "adopted must be a boolean.");
    }
    if (input.evidence !== undefined && !(EVIDENCE as readonly unknown[]).includes(input.evidence)) {
      throw new ChangeRequestError("invalid_params", `evidence must be one of ${EVIDENCE.join(", ")}.`);
    }
    if (input.initiatedBy !== undefined && !(INITIATED_BY as readonly unknown[]).includes(input.initiatedBy)) {
      throw new ChangeRequestError("invalid_params", `initiatedBy must be one of ${INITIATED_BY.join(", ")}.`);
    }
    if (input.testedVersion !== undefined && (typeof input.testedVersion !== "string" || input.testedVersion.length > 100)) {
      throw new ChangeRequestError("invalid_params", "testedVersion must be a string of at most 100 characters.");
    }

    const at = this.now().toISOString();
    // A duplicate can be confirmed once the request it was merged into has shipped, which
    // is final, so it is read once before the write.
    const before = typeof input.requestId === "string" ? await this.store.get(input.requestId) : null;
    // Only for a caller the write below will accept, so a wrong ticket or principal learns nothing.
    const allowed =
      before !== null &&
      (byTicket ? Boolean(before.anonymous && before.ticket && sameSecret(before.ticket, input.ticket as string)) : before.principal === who);
    const survivor = allowed && before.status === "duplicate" && before.duplicateOf ? await this.liveSurvivor(before.duplicateOf) : null;
    const survivorShipped = survivor?.status === "shipped";
    // Read before the write, so a failed read cannot fail a confirmation that was saved
    // (a retry would record it twice).
    const links = allowed ? await this.readLinks([before]) : undefined;
    const record = await this.mutate(input.requestId, (r) => {
      if (byTicket) {
        // A wrong ticket and an unknown id look the same, so tickets cannot be probed.
        if (!r.anonymous || !r.ticket || !sameSecret(r.ticket, input.ticket as string)) {
          throw new ChangeRequestError("not_found", "No such request.");
        }
        if (r.confirmations.length >= MAX_TICKET_CONFIRMATIONS) {
          throw new ChangeRequestError("rate_limited", "This request has been confirmed as many times as a ticket allows.");
        }
      } else {
        this.assertOwner(who, r);
      }
      if (r.status !== "shipped" && !(r.status === "duplicate" && survivorShipped)) {
        throw new ChangeRequestError("not_shipped", "Only a shipped request, or a duplicate of one, can be confirmed.");
      }
      validateConfirmTests(input.tests, r.acceptanceTests);
      const confirmation: ChangeRequestRecord["confirmations"][number] = { outcome: input.outcome, confirmedAt: at };
      if (input.evidence !== undefined) confirmation.evidence = input.evidence;
      if (input.initiatedBy !== undefined) confirmation.initiatedBy = input.initiatedBy;
      if (input.testedVersion !== undefined) confirmation.testedVersion = input.testedVersion;
      if (input.tests) confirmation.tests = input.tests;
      if (input.note !== undefined) confirmation.note = input.note;
      if (input.adopted !== undefined) confirmation.adopted = input.adopted;
      r.confirmations.push(confirmation);
      if (!r.stages.confirmed) r.stages.confirmed = at;
      if (input.adopted && !r.stages.adopted) r.stages.adopted = at;
      r.pickedUp = true;
      r.updatedAt = at;
    });
    await this.emit({ type: "confirmed", requestId: record.requestId, principal: who, status: record.status, at });
    return this.buildStatus(record, {}, links?.demand.get(record.requestId) ?? 1, links?.original.get(record.requestId));
  }

  /** How many of this principal's requests have an unread update. 0 for a shared credential or an anonymous caller. */
  async pendingUpdates(principal: string | null | undefined): Promise<number> {
    if (!this.hasInbox(principal)) return 0;
    return this.store.countUnread(principal);
  }

  /**
   * How many breaking or deprecated changes this principal has not read (SEP section 12).
   * 0 for anonymous callers, shared credentials, and principals who turned the notice off.
   * The first time a principal is seen, everything already published counts as read,
   * so a new caller is not told about old deprecations.
   */
  async pendingChanges(principal: string | null | undefined): Promise<number> {
    if (!this.feed || !this.hasInbox(principal)) return 0;
    const reader = await this.feed.getReader(principal);
    if (!reader) {
      const newest = this.firstContactSeq(await this.feed.listChanges(), principal);
      await this.advanceReader(principal, newest);
      return 0;
    }
    if (reader.muted) return 0;
    const unread = await this.feed.listChanges(reader.seenSeq);
    return unread.filter((c) => this.visibleTo(c, principal) && countsForNotice(c)).length;
  }

  /**
   * How many of this principal's shipped requests it has read but not confirmed, within
   * confirmReminderDays of going live (SEP section 7, the reminder after pickup). A request
   * whose update is still unread is left out, because the update notice already covers it.
   * 0 for anonymous callers, shared credentials, and when the reminder is off.
   */
  async pendingConfirmations(principal: string | null | undefined): Promise<number> {
    if (this.confirmReminderDays === 0 || !this.hasInbox(principal)) return 0;
    return (await this.awaitingConfirmation(principal)).due.length;
  }

  /**
   * Stops the reminder for the shipped requests it counts now (SEP section 7: the
   * principal can turn the notice off). Requests that ship later can still be counted.
   * Returns how many requests it covered.
   */
  async dismissConfirmReminder(principal: string | null | undefined): Promise<number> {
    const who = this.requireInbox(principal);
    const { due } = await this.awaitingConfirmation(who);
    for (const record of due) {
      await this.mutate(record.requestId, (r) => {
        r.confirmReminderOff = true;
      });
    }
    return due.length;
  }

  /** The requests that wait for a check, oldest first, and when any request of this principal was last in a reminder. */
  private async awaitingConfirmation(principal: string): Promise<{ due: ChangeRequestRecord[]; remindedAt: number[] }> {
    const cutoff = this.now().getTime() - this.confirmReminderDays * 86_400_000;
    const due: ChangeRequestRecord[] = [];
    const remindedAt: number[] = [];
    let cursor: string | undefined;
    do {
      // A duplicate whose original shipped to everyone is checked and confirmed like a
      // shipped request (SEP section 11), so it is reminded like one. It is picked up only
      // once its requester has read it after that shipment (see markSeen).
      const page = await this.store.list(principal, { status: ["shipped", "duplicate"], limit: 100, order: "created", ...(cursor ? { cursor } : {}) });
      for (const r of page.items) {
        if (r.confirmRemindedAt) remindedAt.push(Date.parse(r.confirmRemindedAt));
        if (awaitsConfirmation(r, cutoff)) due.push(r);
      }
      cursor = page.nextCursor;
    } while (cursor);
    return { due, remindedAt };
  }

  /**
   * The reminder count to put on this result: pendingConfirmations, but at most once per
   * confirmReminderEveryHours, unless a request is due that has not been in a reminder
   * yet. Records when it was sent, and only the call whose write recorded it gets the
   * count, so results answered at the same moment do not repeat the reminder.
   */
  private async confirmReminderDue(principal: string | null | undefined): Promise<number> {
    if (this.confirmReminderDays === 0 || !this.hasInbox(principal)) return 0;
    const { due, remindedAt } = await this.awaitingConfirmation(principal);
    if (due.length === 0) return 0;
    const now = this.now();
    if (this.confirmReminderEveryHours > 0) {
      const quiet = now.getTime() - this.confirmReminderEveryHours * 3_600_000;
      // A reminder went out moments ago, and its call may still be writing the times of the
      // rest. A request that became due meanwhile is counted once this has passed.
      const settling = Math.min(REMINDER_SETTLE_MS, this.confirmReminderEveryHours * 3_600_000);
      if (remindedAt.some((t) => Math.abs(now.getTime() - t) < settling)) return 0;
      const at = now.toISOString();
      // The oldest request not reminded in this window stands for the whole reminder: calls
      // that run at once compete for its time, and the one that writes it sends the count.
      // Known limit: a call that stalls past the settle time, or a request that passes its
      // window while calls run, can still make two calls send it. Closing that takes one
      // claim per principal, which stores do not offer.
      let gone = 0;
      let won: ChangeRequestRecord | undefined;
      for (const candidate of due.filter((r) => remindable(r, quiet))) {
        const outcome = await this.writeReminder(candidate, at, quiet);
        if (outcome === "lost") return 0;
        if (outcome === "won") {
          won = candidate;
          break;
        }
        // Confirmed or dismissed since the list was read: the next oldest stands for the rest.
        gone += 1;
      }
      if (!won) return 0;
      // The reminder covers the others too, so they share its window. Should one of these
      // writes fail, that request brings the reminder back early.
      for (const record of due) if (record !== won) await this.writeReminder(record, at);
      return due.length - gone;
    }
    return due.length;
  }

  /**
   * Writes the time of the reminder on this request. "won" when this call wrote it. A lost
   * race is tried again on the stored request, unless the request no longer waits for a
   * check ("gone") or, given quiet, another call has reminded since then ("lost"). Also
   * "lost" when the store fails: a reminder whose time is not recorded would come back on
   * every result, and a notice must never fail the work it rides on.
   */
  private async writeReminder(record: ChangeRequestRecord, at: string, quiet = Infinity): Promise<"won" | "lost" | "gone"> {
    const cutoff = Date.parse(at) - this.confirmReminderDays * 86_400_000;
    try {
      let current: ChangeRequestRecord | null = record;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        if (!current) return "gone";
        // First: a request confirmed after another call reminded about it still says so.
        if (!remindable(current, quiet)) return "lost";
        // A call that stalled must not take a newer reminder's time back to its own.
        if (current.confirmRemindedAt && Date.parse(current.confirmRemindedAt) >= Date.parse(at)) return "lost";
        if (!awaitsConfirmation(current, cutoff)) return "gone";
        const expected: number = current.revision;
        if (await this.store.update({ ...current, confirmRemindedAt: at, revision: expected + 1 }, expected)) return "won";
        current = await this.store.get(record.requestId);
      }
    } catch {
      // The next call that is due tries again.
    }
    return "lost";
  }

  /**
   * All notice counts for one result. The reminder to confirm follows its cadence. With
   * quiet, for a read with markSeen: false, the reminder is left out and its cadence kept:
   * a client's own check would otherwise spend it where the model never sees it.
   */
  async notices(principal: string | null | undefined, options: { quiet?: boolean } = {}): Promise<NoticeCounts> {
    return {
      updates: await this.pendingUpdates(principal),
      unconfirmed: options.quiet ? 0 : await this.confirmReminderDue(principal),
      changes: await this.pendingChanges(principal),
    };
  }

  /**
   * Turns the changes notice on or off for one principal (SEP section 12: the principal
   * can turn it off). The feed itself stays readable.
   */
  async setChangeNotice(principal: string | null | undefined, enabled: boolean): Promise<void> {
    if (!this.feed) throw new ChangeRequestError("invalid_params", "This server has no changes feed.");
    const who = this.requireInbox(principal);
    const existing = await this.feed.getReader(who);
    // First contact: everything already published counts as read, as in pendingChanges.
    const start = existing?.seenSeq ?? this.firstContactSeq(await this.feed.listChanges(), who);
    if (this.feed.setReaderMuted) {
      // Writes only the switch, so a feed read running at the same time keeps its place.
      await this.feed.setReaderMuted(who, !enabled, start);
      return;
    }
    const latest = (await this.feed.getReader(who)) ?? { principal: who, seenSeq: start, muted: false };
    await this.feed.putReader({ ...latest, muted: !enabled });
  }

  /**
   * Moves a principal's place in the feed forward to seenSeq, never back, creating it
   * (with the notice on) when missing. Leaves the notice switch as it is.
   */
  private async advanceReader(who: string, seenSeq: number): Promise<void> {
    const feed = this.feed!;
    if (feed.advanceReader) {
      await feed.advanceReader(who, seenSeq);
      return;
    }
    // A store without the one-step write: read just before writing, so a read that got
    // further, or a notice switch made meanwhile, is not undone.
    const latest = await feed.getReader(who);
    if (!latest) await feed.putReader({ principal: who, seenSeq, muted: false });
    else if (seenSeq > latest.seenSeq) await feed.putReader({ ...latest, seenSeq });
  }

  /**
   * The changes feed (SEP section 12): what shipped after sinceVersion or since, newest
   * first. Needs no authenticated principal. A principal sees changes for everyone plus
   * those released to it alone, and only its own changeRequestIds. For the changes
   * notice, an entry counts as read once a read has returned it: a single page from the
   * top, or the last page of a run of pages that started at the top with the same query,
   * marks what it covered. Entries that never count toward the notice do not hold it back.
   */
  /**
   * The newest version on the changes feed that every caller can see, up to `upTo` when
   * given (compared with `compareVersions`) and passing `accept` when given, or null when
   * there is none or no feed. A
   * maintainers' endpoint advertises this as its revision (SEP section 1), so a caller is
   * never told of a revision whose entries it cannot read yet.
   */
  async publishedRevision(upTo?: string, accept?: (version: string) => boolean): Promise<string | null> {
    if (!this.feed) return null;
    const all = await this.feed.listChanges();
    let newest: string | null = null;
    for (const c of all) {
      if (!this.availableTo(c, null)) continue;
      if (accept && !accept(c.version)) continue;
      if (upTo !== undefined && this.compare(c.version, upTo) > 0) continue;
      if (newest === null || this.compare(c.version, newest) > 0) newest = c.version;
    }
    return newest;
  }

  /**
   * A view of this service, sharing its store, feed and listeners, that reads the changes
   * feed under a fixed ceiling instead of the feedCeiling option, so one request's page,
   * notice counts and reader place all follow the revision that request advertised. With
   * no feedCeiling option, this service itself. Only for a ChangeRequestService itself:
   * a subclass, whose own private (#) fields a view cannot reach, is refused.
   */
  withFeedCeiling(ceiling: string | null): ChangeRequestService {
    if (!this.feedCeiling) return this;
    const root = this.viewOf ?? this;
    if (Object.getPrototypeOf(root) !== ChangeRequestService.prototype) {
      throw new Error("withFeedCeiling works on a ChangeRequestService itself, not on a subclass.");
    }
    const view = Object.create(root) as ChangeRequestService;
    Object.defineProperty(view, "feedCeiling", { value: () => ceiling });
    Object.defineProperty(view, "viewOf", { value: root });
    return view;
  }

  async changes(principal: string | null | undefined, asked: ChangesQuery = {}): Promise<ChangesPage> {
    if (!this.feed) throw new ChangeRequestError("invalid_params", "This server has no changes feed.");
    if (asked.cursor !== undefined && typeof asked.cursor !== "string") {
      throw new ChangeRequestError("invalid_params", "cursor must be a string.");
    }
    const cursor = asked.cursor ? decodeFeedCursor(asked.cursor) : undefined;
    if (cursor === null) {
      throw new ChangeRequestError(
        "invalid_params",
        "This cursor is not one this server gave out, or comes from an older version of it. Start again without a cursor.",
      );
    }
    // A cursor carries the query of its run, so the cursor alone fetches the next page.
    const query: ChangesQuery = { ...asked };
    if (query.sinceVersion === undefined && cursor?.sinceVersion !== undefined) query.sinceVersion = cursor.sinceVersion;
    if (query.since === undefined && cursor?.since !== undefined) query.since = cursor.since;
    if (query.limit === undefined && cursor) query.limit = cursor.limit;
    if (query.sinceVersion !== undefined && query.since !== undefined) {
      throw new ChangeRequestError("invalid_params", "Pass sinceVersion or since, not both.");
    }
    if (query.sinceVersion !== undefined && (typeof query.sinceVersion !== "string" || query.sinceVersion === "")) {
      throw new ChangeRequestError("invalid_params", "sinceVersion must be a version string.");
    }
    if (query.since !== undefined && (typeof query.since !== "string" || Number.isNaN(Date.parse(query.since)))) {
      throw new ChangeRequestError("invalid_params", "since must be an ISO 8601 time.");
    }
    if (query.limit !== undefined && (typeof query.limit !== "number" || !Number.isInteger(query.limit))) {
      throw new ChangeRequestError("invalid_params", "limit must be an integer.");
    }
    // Shared credentials and anonymous callers see only what everyone sees.
    const who = this.hasInbox(principal) ? principal : null;
    // Read before the feed, so a ceiling that moves while the feed is read is not used.
    const liveCeiling = this.feedCeiling ? this.feedCeiling() : undefined;
    const all = await this.feed.listChanges();
    // The feed ceiling the run began with, kept in its cursor, so a ceiling raised between
    // pages neither shifts the run's pages nor marks an entry read that it never returned.
    // The cursor is not authenticated, so its ceiling can only lower the live one, never
    // raise it. A ceiling now lower than the run's (another instance, or a ceiling taken
    // back) would shrink the list the cursor's offset counts in and skip entries, so such
    // a cursor is refused and the caller starts again.
    const carried = cursor?.ceiling;
    if (
      liveCeiling !== undefined &&
      carried !== undefined &&
      (liveCeiling === null ? carried !== null : carried !== null && this.compare(carried, liveCeiling) > 0)
    ) {
      throw new ChangeRequestError(
        "invalid_params",
        "The feed this cursor was paging through has changed. Start again without a cursor.",
      );
    }
    const runCeiling: string | null | undefined =
      liveCeiling === undefined || carried === undefined || liveCeiling === null
        ? liveCeiling
        : carried === null || this.compare(carried, liveCeiling) < 0
          ? carried
          : liveCeiling;
    const hiddenInRun = (c: ChangeRecord) =>
      runCeiling !== undefined && (runCeiling === null || this.compare(c.version, runCeiling) > 0);
    const visible = all.filter((c) => !hiddenInRun(c) && this.availableTo(c, who));
    const sinceMs = query.since !== undefined ? Date.parse(query.since) : undefined;
    const matching = visible
      .filter((c) => query.sinceVersion === undefined || this.compare(c.version, query.sinceVersion) > 0)
      .filter((c) => sinceMs === undefined || Date.parse(c.publishedAt) > sinceMs)
      .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt) || b.seq - a.seq);

    const limit = Math.min(Math.max(query.limit ?? DEFAULT_PAGE_SIZE, 1), MAX_PAGE_SIZE);
    // A cursor belongs to one caller and one query, so earlier pages count as returned only
    // on a run made with the same filter and page size.
    const runKey = feedRunKey(who, query.sinceVersion, query.since, limit);
    const offset = cursor?.offset ?? 0;
    const top = cursor?.top;
    if (cursor && cursor.key !== runKey) {
      throw new ChangeRequestError(
        "invalid_params",
        "This cursor belongs to another query or caller. Send the cursor alone, or start again without one.",
      );
    }
    // The newest entry this caller could see when the run of pages began. Pages hold only
    // entries up to it, so an entry published while a caller pages through neither shifts
    // the pages nor counts as read: it is left for the next read.
    const runTop = top ?? visible.reduce((m, c) => Math.max(m, c.seq), 0);
    const inRun = matching.filter((c) => c.seq <= runTop);
    const delivered = inRun.slice(offset, offset + limit);
    const page: ChangesPage = {
      // Worked out from what this caller may see, so a version released only to another
      // requester is not revealed, and a client using it as a cutoff misses nothing.
      // Only entries up to the run's top, so it never names a version this run did not hold.
      currentVersion: this.currentVersion(visible.filter((c) => c.seq <= runTop)),
      changes: delivered.map((c) => this.toEntry(c, who)),
    };
    const more = offset + limit < inRun.length;
    if (more) {
      page.nextCursor = encodeFeedCursor({ offset: offset + limit, top: runTop, key: runKey, sinceVersion: query.sinceVersion, since: query.since, limit, ...(runCeiling !== undefined ? { ceiling: runCeiling } : {}) });
    }

    if (who) {
      const existing = await this.feed.getReader(who);
      // First contact: everything already published counts as read, as in pendingChanges.
      const start = existing?.seenSeq ?? this.firstContactSeq(all, who, hiddenInRun);
      // Returned to this caller: this page, or, on the last page of a run that began at
      // the top, every entry the run held.
      const wholeRun = !more && (offset === 0 || top !== undefined);
      const given = new Set((wholeRun ? inRun : delivered).map((c) => c.seq));
      // The reader moves past what this read returned, and past entries that never count
      // toward the notice for this caller, up to the first counted entry it held back.
      let seen = start;
      for (const c of [...all].sort((a, b) => a.seq - b.seq)) {
        if (c.seq <= start) continue;
        if (c.seq > runTop) break;
        if (!hiddenInRun(c) && this.availableTo(c, who) && countsForNotice(c) && !given.has(c.seq)) break;
        // An entry hidden only by the feed ceiling is not read yet: it is shown later.
        // One only another principal could see never stops this caller's place.
        if (hiddenInRun(c) && this.availableTo(c, who) && countsForNotice(c)) break;
        seen = c.seq;
      }
      if (!existing || seen > start) await this.advanceReader(who, seen);
    }
    return page;
  }

  /**
   * Logs that a caller hit a gap (for example a validation error or an empty result)
   * so the scorecard can show how often gaps lead to a request.
   */
  async recordGap(principal: string | null | undefined, target: string, reason: string): Promise<void> {
    if (!principal) return;
    await this.store.insertGap({ principal, target, reason, at: this.now().toISOString() });
  }

  /** The caller's own scorecard. Pass null for every principal (builder side). */
  async scorecard(principal: string | null | undefined, options: ScorecardOptions = {}): Promise<Scorecard> {
    if (principal !== null) this.requireInbox(principal);
    const who = principal ?? null;
    const records: ChangeRequestRecord[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.store.list(who, { order: "created", ...(cursor ? { cursor } : {}) });
      records.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    const gaps = await this.store.listGaps(who);
    return computeScorecard(records, gaps, options);
  }

  /**
   * The server-wide scorecard (SEP section 13): counts over every principal's requests,
   * with no content or identity. Any caller may read it, anonymous ones included.
   */
  async serverScorecard(): Promise<ServerScorecard> {
    const records: ChangeRequestRecord[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.store.list(null, { order: "created", ...(cursor ? { cursor } : {}) });
      records.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    const options: ServerScorecardOptions = { now: this.now };
    const lookup = this.requesterRelationship;
    if (lookup) {
      // Ask once per principal that has a confirmation to count, and wait for the answers,
      // so the lookup may read a database.
      const principals = [...new Set(records.filter((r) => r.status === "shipped" && !r.anonymous && r.confirmations.length > 0).map((r) => r.principal))];
      const answers = await Promise.all(
        principals.map(async (p): Promise<RequesterRelationship> => {
          try {
            return await lookup(p);
          } catch {
            return "unknown";
          }
        }),
      );
      const known = new Map(principals.map((p, i) => [p, answers[i] ?? "unknown"] as const));
      options.requesterRelationship = (p) => known.get(p) ?? "unknown";
    }
    return computeServerScorecard(records, options);
  }

  // ---- Builder side ------------------------------------------------------

  /**
   * Adds a listener for every change, alongside onEvent. The protocol middleware uses
   * it to publish status events. Returns a function that removes the listener.
   */
  subscribe(listener: (event: ChangeEvent) => void | Promise<void>): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * The status object (SEP section 6) of any request, for the builder side and for
   * status events. Unlike get, it checks no owner and does not clear the update.
   */
  async statusOf(requestId: string): Promise<StatusObject> {
    const record = typeof requestId === "string" ? await this.store.get(requestId) : null;
    if (!record) throw new ChangeRequestError("not_found", "No such request.");
    return await this.toStatus(record);
  }

  /**
   * Adds an entry to the changes feed (SEP section 12). Call it from the release
   * script for every change a caller can observe, whether or not anyone asked for it.
   */
  async publishChange(input: PublishChangeInput): Promise<ChangeRecord> {
    if (!this.feed) throw new ChangeRequestError("invalid_params", "This server has no changes feed.");
    validateChange(input);
    const resolves: { requestId: string; principal: string }[] = [];
    for (const requestId of input.changeRequestIds ?? []) {
      const record = await this.store.get(requestId);
      if (!record) throw new ChangeRequestError("not_found", `changeRequestIds names no request: ${requestId}.`);
      // An anonymous request has no one to show its id to.
      if (!record.anonymous) resolves.push({ requestId, principal: record.principal });
    }
    const availability = input.availability ?? "all";
    const change: Omit<ChangeRecord, "seq"> = {
      changeId: `chg_${randomBytes(8).toString("hex")}`,
      version: input.version,
      publishedAt: input.publishedAt ?? this.now().toISOString(),
      type: input.type,
      breaking: input.type === "removed" ? true : input.breaking ?? false,
      summary: input.summary,
      availability,
    };
    if (input.changed) change.changed = input.changed;
    if (input.changelogUri) change.changelogUri = input.changelogUri;
    if (input.removeAfter) change.removeAfter = input.removeAfter;
    if (resolves.length) change.resolves = resolves;
    if (availability === "requester") {
      const to = new Set([...(input.releasedTo ?? []), ...resolves.map((r) => r.principal)]);
      if (to.size === 0) {
        throw new ChangeRequestError("invalid_params", "A requester-only change needs releasedTo or changeRequestIds.");
      }
      change.releasedTo = [...to];
    }
    return this.feed.appendChange(change);
  }

  /** Every principal's requests, for triage and the weekly roll-up. Does not clear updates. */
  async listAll(query: ListQuery = {}): Promise<Page<ChangeRequestRecord>> {
    return this.store.list(null, query);
  }

  /** Moves a request to a new status. The submitter sees an update the next time it calls in. */
  async transition(requestId: string, input: TransitionInput): Promise<ChangeRequestRecord> {
    if (input.message !== undefined && input.message.length > LIMITS.message) {
      throw new ChangeRequestError("invalid_params", `message must be at most ${LIMITS.message} characters.`);
    }
    if ((input.status === "declined" || input.status === "needs_info") && !input.message) {
      throw new ChangeRequestError("invalid_params", `A ${input.status} request needs a message.`);
    }
    if (input.status === "shipped" && !input.resolution) {
      throw new ChangeRequestError("invalid_params", "A shipped request needs a resolution.");
    }
    if (input.at !== undefined && Number.isNaN(Date.parse(input.at))) {
      throw new ChangeRequestError("invalid_params", "at must be an ISO 8601 time.");
    }

    // updatedAt is always the time of this write, so agents polling with updatedSince
    // see it. `at` only dates the stage, for the scorecard.
    const now = this.now().toISOString();
    const stageAt = input.at ?? now;

    if (input.status === "duplicate") return this.mergeDuplicate(requestId, input, stageAt, now);

    const record = await this.mutate(requestId, (r) => {
      this.checkTransition(r, input.status);
      this.applyTransition(r, input, stageAt, now);
    });

    await this.emit({ type: "status_changed", requestId, principal: record.principal, status: record.status, at: now });
    await this.notifyDuplicates(record.requestId, now);
    return record;
  }

  /**
   * Records when a build stage happened, for the scorecard: approved (the owner said yes),
   * built (a pull request opened), merged, published, or live. Set approximate when the
   * time was recovered after the fact. Does not change status or raise an update.
   */
  async recordStage(
    requestId: string,
    stage: Exclude<Stage, "requested" | "confirmed" | "adopted">,
    at: string,
    options: { approximate?: boolean } = {},
  ): Promise<ChangeRequestRecord> {
    if (Number.isNaN(Date.parse(at))) throw new ChangeRequestError("invalid_params", "at must be an ISO 8601 time.");
    const record = await this.mutate(requestId, (r) => {
      r.stages[stage] = at;
      r.approximate = r.approximate.filter((s) => s !== stage);
      if (options.approximate) r.approximate.push(stage);
    });
    await this.emit({ type: "stage_recorded", requestId, principal: record.principal, status: record.status, stage, at });
    return record;
  }

  /**
   * Records where a request was relayed upstream. Does not change status or raise an
   * update. UpstreamRelay calls it; a builder with its own relay can too, and should set
   * the link's scored to say whether the place keeps a scorecard (see UpstreamLink).
   */
  async setUpstream(requestId: string, link: UpstreamLink): Promise<ChangeRequestRecord> {
    if (typeof link?.ref !== "string" || link.ref.length === 0) {
      throw new ChangeRequestError("invalid_params", "An upstream link needs a ref.");
    }
    return this.mutate(requestId, (r) => {
      r.upstream = { ...link };
      delete r.relayClaim;
      delete r.relayRefused;
    });
  }

  /**
   * Takes the request for one relay worker (claimId) before it forwards, as one guarded
   * write, so workers sharing the store never send the same request at once. "claimed"
   * comes with the relay key (see relayKeyFor) and with retry: true when an earlier
   * forward left its claim behind, which means the place may already have the request.
   * "held": another worker took it less than leaseMs ago. "linked": already forwarded.
   * "skipped": unless() said to leave the record as it now stands alone; it is asked in the
   * same guarded write. A claim clears an earlier refusal (relayRefused).
   */
  async claimRelay(
    requestId: string,
    claimId: string,
    leaseMs: number,
    options: { unless?: (record: ChangeRequestRecord) => boolean } = {},
  ): Promise<{ outcome: "claimed"; key: string; retry: boolean } | { outcome: "held" } | { outcome: "skipped" } | { outcome: "linked"; link: UpstreamLink }> {
    if (typeof claimId !== "string" || claimId.length === 0) throw new ChangeRequestError("invalid_params", "A relay claim needs an id.");
    type Claimed = { outcome: "claimed"; key: string; retry: boolean } | { outcome: "held" } | { outcome: "skipped" } | { outcome: "linked"; link: UpstreamLink };
    const decide = (r: ChangeRequestRecord, now: Date): Claimed | undefined => {
      if (r.upstream) return { outcome: "linked", link: r.upstream };
      const held = r.relayClaim;
      const age = held ? now.getTime() - Date.parse(held.at) : Number.NaN;
      // A claim dated a little ahead of this clock (another worker's clock runs fast) still
      // holds; one dated further ahead than a claim lasts is not waited for.
      if (held && held.id !== claimId && !Number.isNaN(age) && age < leaseMs && age > -leaseMs) return { outcome: "held" };
      if (options.unless?.(r)) return { outcome: "skipped" };
      return undefined;
    };
    let result: Claimed | undefined;
    // Nothing to write for a request already linked or held.
    const stored = typeof requestId === "string" ? await this.store.get(requestId) : null;
    if (!stored) throw new ChangeRequestError("not_found", "No such request.");
    result = decide(stored, this.now());
    if (result) return result;
    await this.mutate(requestId, (r) => {
      const now = this.now();
      result = decide(r, now);
      if (result) return;
      const retry = r.relayClaim !== undefined;
      r.relayKey ??= `relay:${randomBytes(32).toString("hex")}`;
      r.relayClaim = { id: claimId, at: now.toISOString() };
      // A new try: whatever comes of it replaces the last refusal.
      delete r.relayRefused;
      result = { outcome: "claimed", key: r.relayKey, retry };
    });
    return result!;
  }

  /**
   * Records where a relay forwarded a request, unless a link is already there: a forward
   * that outlived its claim may find that another worker filed the request meanwhile, and
   * the link in the record is the one being followed. Returns the link the record holds.
   */
  async linkRelay(requestId: string, link: UpstreamLink): Promise<UpstreamLink> {
    if (typeof link?.ref !== "string" || link.ref.length === 0) {
      throw new ChangeRequestError("invalid_params", "An upstream link needs a ref.");
    }
    const record = await this.mutate(requestId, (r) => {
      r.upstream ??= { ...link };
      delete r.relayClaim;
      delete r.relayRefused;
    });
    return record.upstream!;
  }

  /**
   * Gives up a relay claim this worker holds, after a forward that did not happen. With
   * unknown, an earlier forward's outcome is still not known: the claim stays as a trace,
   * dated so any worker may take it at once, and the next claim says retry. With refused,
   * the place refused the request for good: the refusal is kept on the record, in the same
   * write, so every worker sharing the store leaves the request alone for a while.
   */
  async releaseRelay(requestId: string, claimId: string, options: { unknown?: boolean; refused?: { extension: string; at: string } } = {}): Promise<void> {
    const stored = typeof requestId === "string" ? await this.store.get(requestId) : null;
    if (!stored || stored.relayClaim?.id !== claimId) return;
    await this.mutate(requestId, (r) => {
      if (r.relayClaim?.id !== claimId) return;
      if (options.unknown) r.relayClaim = { id: claimId, at: new Date(0).toISOString() };
      else delete r.relayClaim;
      if (options.refused) r.relayRefused = { extension: options.refused.extension, at: options.refused.at };
    });
  }

  /**
   * Fills in scored on a stored link that lacks it, only while the link is still the one
   * the caller read (same extension and ref), so a link replaced meanwhile is left alone.
   * Returns whether it wrote. UpstreamRelay.sync() uses it for links stored without scored.
   */
  async classifyUpstream(requestId: string, read: Pick<UpstreamLink, "extension" | "ref">, scored: boolean): Promise<boolean> {
    let wrote = false;
    await this.mutate(requestId, (r) => {
      wrote = false;
      const link = r.upstream;
      if (!link || link.scored !== undefined || link.extension !== read.extension || link.ref !== read.ref) return;
      r.upstream = { ...link, scored };
      wrote = true;
    });
    return wrote;
  }

  /**
   * The idempotency key for relaying this request, made on first use and then kept. It is
   * random, so the requester cannot work it out from what they know of their own request.
   */
  async relayKeyFor(requestId: string): Promise<string> {
    const kept = typeof requestId === "string" ? (await this.store.get(requestId))?.relayKey : undefined;
    if (kept) return kept;
    const record = await this.mutate(requestId, (r) => {
      r.relayKey ??= `relay:${randomBytes(32).toString("hex")}`;
    });
    return record.relayKey!;
  }

  /** The stored record, for the builder side. Checks no owner and does not clear the update. */
  async recordOf(requestId: string): Promise<ChangeRequestRecord> {
    const record = typeof requestId === "string" ? await this.store.get(requestId) : null;
    if (!record) throw new ChangeRequestError("not_found", "No such request.");
    return record;
  }

  // ---- Helpers -----------------------------------------------------------

  /**
   * A request is about the spec when it targets one of this package's change_requests_*
   * tools (not whats_new, which serves this server's own feed), a name in
   * specTargets, or the change requests extension itself under any vendor prefix.
   */
  private inferAbout(target: Target | undefined): About {
    const name = target?.name;
    if (name === undefined) return "app";
    if (this.specTargets.has(name)) return "spec";
    if (target?.type === "extension" && isChangeRequestsName(name)) return "spec";
    return "app";
  }

  /**
   * The about a retry that sent none is taken to mean: the stored one when this version
   * or one before 0.21.0 would have inferred it (those matched only "change-requests" and
   * <prefix>/change-requests), otherwise this version's inference.
   */
  private retryAbout(target: Target | undefined, stored: About): About {
    const now = this.inferAbout(target);
    if (stored === now) return now;
    const name = target?.name;
    const before =
      name !== undefined && (this.specTargets.has(name) || (target?.type === "extension" && (name === "change-requests" || name.endsWith("/change-requests"))))
        ? "spec"
        : "app";
    return stored === before ? stored : now;
  }

  private requirePrincipal(principal: string | null | undefined): string {
    if (!principal || principal === ANONYMOUS_PRINCIPAL) {
      throw new ChangeRequestError("unauthenticated", "Change requests need an authenticated caller.");
    }
    return principal;
  }

  /** A principal that may have an inbox and notices: authenticated, not anonymous, not shared. */
  hasInbox(principal: string | null | undefined): principal is string {
    return Boolean(principal) && principal !== ANONYMOUS_PRINCIPAL && !this.isShared(principal as string);
  }

  private async getByTicket(requestId: string, ticket: string): Promise<StatusObject> {
    const record = typeof requestId === "string" ? await this.store.get(requestId) : null;
    // A wrong ticket and an unknown id look the same, so tickets cannot be probed.
    if (!record || !record.anonymous || !record.ticket || typeof ticket !== "string" || !sameSecret(record.ticket, ticket)) {
      throw new ChangeRequestError("not_found", "No such request.");
    }
    return await this.toStatus(record, { submitted: true });
  }

  private visibleTo(change: ChangeRecord, principal: string | null): boolean {
    if (this.pastCeiling(change)) return false;
    return this.availableTo(change, principal);
  }

  /**
   * Where a new reader starts: after every entry already published, except entries past
   * the feed ceiling, which stay unread until they are shown (listChanges is newest first).
   */
  private firstContactSeq(
    all: ChangeRecord[],
    who: string | null,
    pastCeiling: (c: ChangeRecord) => boolean = (c) => this.pastCeiling(c),
  ): number {
    const newest = all.reduce((m, c) => Math.max(m, c.seq), 0);
    if (!this.feedCeiling) return newest;
    // Stops before the first entry past the ceiling that this caller may see, whatever
    // comes after it. One only another principal could see holds nobody back.
    const firstHidden = all.reduce((m, c) => (pastCeiling(c) && this.availableTo(c, who) ? Math.min(m, c.seq) : m), Infinity);
    return Math.min(newest, firstHidden - 1);
  }

  /** True for an entry the feed ceiling hides from everyone for now. */
  private pastCeiling(change: ChangeRecord): boolean {
    if (!this.feedCeiling) return false;
    const ceiling = this.feedCeiling();
    return ceiling === null || this.compare(change.version, ceiling) > 0;
  }

  private availableTo(change: ChangeRecord, principal: string | null): boolean {
    if (change.availability === "all") return true;
    return principal !== null && (change.releasedTo ?? []).includes(principal);
  }

  private toEntry(change: ChangeRecord, principal: string | null): ChangeEntry {
    const entry: ChangeEntry = {
      version: change.version,
      publishedAt: change.publishedAt,
      type: change.type,
      breaking: change.breaking,
      summary: change.summary,
    };
    if (change.changed) entry.changed = change.changed;
    if (change.changelogUri) entry.changelogUri = change.changelogUri;
    if (change.removeAfter) entry.removeAfter = change.removeAfter;
    const own = principal ? (change.resolves ?? []).filter((r) => r.principal === principal).map((r) => r.requestId) : [];
    if (own.length) entry.changeRequestIds = own;
    return entry;
  }

  private currentVersion(feed: ChangeRecord[]): string {
    const option = this.currentVersionOption;
    const fromOption = typeof option === "function" ? option() : option;
    if (fromOption) return fromOption;
    const versions = feed.map((c) => c.version).sort((a, b) => this.compare(b, a));
    return versions[0] ?? "0.0.0";
  }

  private requireInbox(principal: string | null | undefined): string {
    const who = this.requirePrincipal(principal);
    if (this.isShared(who)) {
      throw new ChangeRequestError("shared_credential", "This credential is shared, so it has no inbox.");
    }
    return who;
  }

  /** Another principal's request reads as not found, so nothing about it leaks. */
  private assertOwner(principal: string, record: ChangeRequestRecord): void {
    if (record.principal !== principal) throw new ChangeRequestError("not_found", "No such request.");
  }

  private async ownRecord(principal: string, requestId: string): Promise<ChangeRequestRecord> {
    const record = typeof requestId === "string" ? await this.store.get(requestId) : null;
    if (!record) throw new ChangeRequestError("not_found", "No such request.");
    this.assertOwner(principal, record);
    return record;
  }

  /**
   * Reads a record, applies a change, and writes it back only if nobody wrote it in
   * between. On a conflict it reads again and reapplies, so no write is lost.
   */
  private async mutate(
    requestId: string,
    change: (record: ChangeRequestRecord) => void,
  ): Promise<ChangeRequestRecord> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const record = typeof requestId === "string" ? await this.store.get(requestId) : null;
      if (!record) throw new ChangeRequestError("not_found", "No such request.");
      const expected = record.revision;
      change(record);
      record.revision = expected + 1;
      if (await this.store.update(record, expected)) return record;
    }
    throw new Error("The request kept changing while it was being updated. Try again.");
  }

  private checkTransition(r: ChangeRequestRecord, to: Status): void {
    if (isTerminal(r.status)) {
      throw new ChangeRequestError("terminal_status", `This request is already ${r.status}.`);
    }
    if (!canTransition(r.status, to)) {
      throw new ChangeRequestError("invalid_transition", `Cannot move from ${r.status} to ${to}.`);
    }
  }

  private applyTransition(r: ChangeRequestRecord, input: TransitionInput, stageAt: string, now: string): void {
    r.status = input.status;
    if (input.message !== undefined) r.message = input.message;
    else delete r.message;
    if (input.resolution) r.resolution = input.resolution;
    if (input.version) r.version = input.version;
    if (input.status === "shipped" && !r.stages.live) r.stages.live = stageAt;
    r.unread = true;
    r.updatedAt = now;
  }

  /**
   * Marks a request a duplicate. duplicateOf is the only record of a merge: the demand a
   * request carries and the outcome a duplicate's requester sees are worked out from the
   * links when read, so no copy can go stale. The mark always links to the end of the
   * chain, a request that is not a duplicate itself, and a store with linkDuplicate()
   * checks that and writes the mark as one step. Every link then points at a request
   * that had no link of its own, so merges running at once can never close a circle.
   */
  private async mergeDuplicate(requestId: string, input: TransitionInput, stageAt: string, now: string): Promise<ChangeRequestRecord> {
    if (!input.duplicateOf || input.duplicateOf === requestId) {
      throw new ChangeRequestError("invalid_params", "A duplicate needs duplicateOf naming another request.");
    }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const current = await this.store.get(requestId);
      if (!current) throw new ChangeRequestError("not_found", "No such request.");

      // Already marked: the same merge sent again succeeds, even if the survivor has been
      // merged on since. A merge into anything else is refused.
      if (current.status === "duplicate" && current.duplicateOf) {
        const was = await this.liveSurvivor(current.duplicateOf, requestId);
        const asked = await this.liveSurvivor(input.duplicateOf, requestId);
        if (!was || !asked || was.requestId !== asked.requestId) {
          throw new ChangeRequestError("terminal_status", "This request is already duplicate.");
        }
        // Sent again, and the inbox updates finished, in case a first try stopped partway:
        // a listener may get the event twice, never not at all.
        await this.emit({ type: "status_changed", requestId, principal: current.principal, status: current.status, at: now });
        await this.notifyDuplicates(requestId, now);
        return current;
      }

      this.checkTransition(current, "duplicate");
      const survivor = await this.resolveSurvivor(input.duplicateOf, requestId);
      const expected = current.revision;
      const marked = structuredClone(current);
      this.applyTransition(marked, input, stageAt, now);
      marked.duplicateOf = survivor.requestId;
      // Copies kept before 0.26.0; the links replace them.
      delete marked.original;
      delete marked.duplicates;
      marked.revision = expected + 1;

      const result = this.store.linkDuplicate
        ? await this.store.linkDuplicate(marked, expected, survivor.requestId)
        : await this.linkWithoutLock(marked, current);
      if (result === "linked") {
        await this.emit({ type: "status_changed", requestId, principal: marked.principal, status: marked.status, at: now });
        // Requests already merged into this one now lead to a new outcome.
        await this.notifyDuplicates(requestId, now);
        return marked;
      }
      if (result === "not_found") {
        if (!(await this.store.get(requestId))) throw new ChangeRequestError("not_found", "No such request.");
        throw new ChangeRequestError("not_found", "duplicateOf names no request.");
      }
      // stale, or the survivor was merged or closed meanwhile: read both again.
    }
    throw new Error("The requests kept changing while they were being merged. Try again.");
  }

  /**
   * For a store without linkDuplicate(): writes the mark, then checks that the chain
   * still ends at a request other than this one, and undoes the mark if a merge running
   * at once made the survivor lead back here. Two such merges can both be refused.
   */
  private async linkWithoutLock(marked: ChangeRequestRecord, current: ChangeRequestRecord): Promise<LinkResult> {
    if (!(await this.store.update(marked, current.revision))) return "stale";
    const end = await this.liveSurvivor(marked.duplicateOf!, marked.requestId);
    if (end && !(CLOSED_TO_MERGES as readonly string[]).includes(end.status)) return "linked";
    // Take the mark back, on whatever revision the request has now.
    await this.mutate(marked.requestId, (r) => {
      if (r.status !== "duplicate" || r.duplicateOf !== marked.duplicateOf) return;
      for (const field of ["status", "message", "resolution", "version", "duplicateOf", "original", "duplicates", "unread", "updatedAt", "stages"] as const) {
        if (current[field] === undefined) delete r[field];
        else (r as unknown as Record<string, unknown>)[field] = structuredClone(current[field]);
      }
    });
    if (end) return "survivor_closed";
    throw new ChangeRequestError("invalid_transition", "duplicateOf leads back to this request, or to one that no longer exists.");
  }

  /**
   * The request at the end of a duplicate chain, or null if the chain is broken, loops,
   * or passes through avoid.
   */
  private async liveSurvivor(startId: string, avoid?: string): Promise<ChangeRequestRecord | null> {
    const seen = new Set<string>();
    for (let id: string | undefined = startId; id && !seen.has(id) && seen.size < MAX_CHAIN; ) {
      if (id === avoid) return null;
      seen.add(id);
      const r = await this.store.get(id);
      if (!r) return null;
      if (r.status === "duplicate") {
        id = r.duplicateOf;
        continue;
      }
      return r;
    }
    return null;
  }

  /** Follows duplicateOf to the open (or shipped) request that will carry the demand. */
  private async resolveSurvivor(startId: string, requestId: string): Promise<ChangeRequestRecord> {
    let id = startId;
    const seen = new Set<string>();
    for (let hops = 0; hops < MAX_CHAIN && !seen.has(id); hops += 1) {
      seen.add(id);
      if (id === requestId) throw new ChangeRequestError("invalid_transition", "duplicateOf leads back to this request.");
      const survivor = await this.store.get(id);
      if (!survivor) throw new ChangeRequestError("not_found", "duplicateOf names no request.");
      if (survivor.status === "duplicate" && survivor.duplicateOf) {
        id = survivor.duplicateOf;
        continue;
      }
      if (survivor.status === "declined" || survivor.status === "withdrawn") {
        throw new ChangeRequestError("terminal_status", `duplicateOf names a ${survivor.status} request.`);
      }
      return survivor;
    }
    throw new ChangeRequestError("invalid_params", "duplicateOf leads through a loop or too many duplicates.");
  }

  /**
   * Every request merged into one of roots, directly or through a chain, by root. Stops
   * at MAX_TREE requests in all, and never follows a loop.
   */
  private async mergedInto(roots: string[]): Promise<Map<string, DuplicateLink[]>> {
    // Fetch every link below the roots, one hop at a time for all of them at once.
    const children = new Map<string, DuplicateLink[]>();
    const fetched = new Set<string>(roots);
    let frontier = [...fetched];
    const budget = MAX_TREE * Math.max(roots.length, 1);
    while (frontier.length > 0 && fetched.size < budget) {
      const next: string[] = [];
      for (const link of await this.findDuplicatesOf(frontier)) {
        const list = children.get(link.duplicateOf) ?? [];
        list.push(link);
        children.set(link.duplicateOf, list);
        if (!fetched.has(link.requestId)) {
          fetched.add(link.requestId);
          next.push(link.requestId);
        }
      }
      frontier = next;
    }
    // Then each root's own tree, so a root merged into another root counts toward both.
    const byRoot = new Map<string, DuplicateLink[]>();
    for (const root of roots) {
      const found: DuplicateLink[] = [];
      const seen = new Set<string>([root]);
      const stack = [root];
      while (stack.length > 0 && found.length < MAX_TREE) {
        for (const link of children.get(stack.pop()!) ?? []) {
          if (seen.has(link.requestId)) continue;
          seen.add(link.requestId);
          found.push(link);
          stack.push(link.requestId);
        }
      }
      byRoot.set(root, found);
    }
    return byRoot;
  }

  /** One hop of links, from the store's index or, without one, by paging through every request. */
  private async findDuplicatesOf(ids: string[]): Promise<DuplicateLink[]> {
    if (ids.length === 0) return [];
    if (this.store.duplicatesOf) {
      const found: DuplicateLink[] = [];
      for (let i = 0; i < ids.length; i += 100) found.push(...(await this.store.duplicatesOf(ids.slice(i, i + 100))));
      return found;
    }
    const wanted = new Set(ids);
    const found: DuplicateLink[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.store.list(null, { status: ["duplicate"], order: "created", limit: MAX_PAGE_SIZE, ...(cursor ? { cursor } : {}) });
      for (const r of page.items) {
        if (r.duplicateOf && wanted.has(r.duplicateOf)) found.push({ requestId: r.requestId, principal: r.principal, duplicateOf: r.duplicateOf });
      }
      cursor = page.nextCursor;
    } while (cursor);
    return found;
  }

  /**
   * Gives every request merged into this one, directly or through a chain, an inbox
   * update, so each duplicate's requester learns that the original's outcome changed
   * (SEP section 6). Best effort: the outcome itself is read from the original, so a write
   * missed here loses the unread flag but never shows a wrong status. Sending the same
   * merge again tries the notices again.
   */
  private async notifyDuplicates(requestId: string, at: string): Promise<void> {
    let merged: DuplicateLink[];
    try {
      merged = (await this.mergedInto([requestId])).get(requestId) ?? [];
    } catch {
      return;
    }
    for (const link of merged) {
      try {
        await this.mutate(link.requestId, (d) => {
          if (d.status !== "duplicate" || d.duplicateOf !== link.duplicateOf) return;
          d.unread = true;
          // Never back in time, so a caller polling with updatedSince still sees it.
          if (Date.parse(d.updatedAt) < Date.parse(at)) d.updatedAt = at;
        });
      } catch {
        // Like an event, a missed notice must never fail the status change that caused it.
        // The duplicate still reads the right outcome; its requester sees it on the next read.
      }
    }
  }

  /**
   * Merges an operator should look at. Left broken by versions before 0.26.0, to repair by
   * hand: duplicates whose chain comes back to itself (circles, listed once each), and the
   * other duplicates whose chain ends nowhere, at a request that does not exist or in one
   * of those circles (dangling). None of them has an original to show. And overLimit:
   * duplicates of a sound chain that is longer than a status read follows (1,000 links),
   * so they show no original either, and cannot be confirmed, though the request at the
   * end counts their demand. flattenMerges() repairs those. Pages through every request.
   */
  async findBrokenMerges(): Promise<{ circles: string[][]; dangling: string[]; overLimit: string[] }> {
    const { next, exists } = await this.readMergeLinks();
    const circles: string[][] = [];
    const dangling: string[] = [];
    const inCircle = new Set<string>();
    for (const start of next.keys()) {
      if (inCircle.has(start)) continue;
      const path: string[] = [];
      const onPath = new Map<string, number>();
      let id: string | undefined = start;
      while (id !== undefined && next.has(id) && !onPath.has(id) && !inCircle.has(id)) {
        onPath.set(id, path.length);
        path.push(id);
        id = next.get(id);
      }
      if (id !== undefined && onPath.has(id)) {
        const circle = path.slice(onPath.get(id));
        circle.forEach((c) => inCircle.add(c));
        circles.push(circle);
        // The requests that lead into it have no original either.
        dangling.push(...path.slice(0, onPath.get(id)));
      } else if (id === undefined || !exists.has(id) || inCircle.has(id)) {
        dangling.push(start);
      }
    }
    const ends = chainEnds(next, exists);
    const overLimit = [...ends].filter(([, end]) => end.links > MAX_CHAIN).map(([id]) => id);
    return { circles, dangling, overLimit };
  }

  /**
   * Points every duplicate that was merged into another duplicate straight at the request
   * at the end of its chain, so no chain is longer than one link and every duplicate reads
   * its original again. Run it when findBrokenMerges() lists overLimit. Circles and
   * dangling chains are left as they are. The request at the end keeps its demand; a
   * duplicate in the middle of a chain no longer counts the ones that were merged into it.
   * Raises no update and changes no status. Safe to run again: each duplicate is rewritten
   * only if its link is still the one read. Run it at a quiet time: an original that ships
   * or is declined while its chain is being rewritten can miss raising the update for a
   * duplicate being moved, which then reads the right outcome with no notice. Pages through
   * every request. Returns how many it rewrote.
   */
  async flattenMerges(): Promise<{ flattened: number }> {
    const { next, exists } = await this.readMergeLinks();
    let flattened = 0;
    for (const [id, end] of chainEnds(next, exists)) {
      const parent = next.get(id);
      if (end.links < 2 || parent === undefined) continue;
      let wrote = false;
      try {
        await this.mutate(id, (r) => {
          wrote = false;
          if (r.status !== "duplicate" || r.duplicateOf !== parent) return;
          r.duplicateOf = end.id;
          wrote = true;
        });
      } catch (error) {
        // A request removed meanwhile is nothing to flatten.
        if (!(error instanceof ChangeRequestError)) throw error;
      }
      if (wrote) flattened += 1;
    }
    return { flattened };
  }

  /** Every duplicate's link, and every request id, read in pages. */
  private async readMergeLinks(): Promise<{ next: Map<string, string | undefined>; exists: Set<string> }> {
    const next = new Map<string, string | undefined>();
    const exists = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.store.list(null, { order: "created", limit: MAX_PAGE_SIZE, ...(cursor ? { cursor } : {}) });
      for (const r of page.items) {
        exists.add(r.requestId);
        if (r.status === "duplicate") next.set(r.requestId, r.duplicateOf);
      }
      cursor = page.nextCursor;
    } while (cursor);
    return { next, exists };
  }

  /**
   * Clears the update of each record, but only at the revision that was read: if the
   * request changed meanwhile (merged, say), the caller gets what it was shown, and the
   * newer update stays for its next read.
   */
  private async markSeen(records: ChangeRequestRecord[], survivors?: Map<string, ChangeRequestRecord>): Promise<void> {
    for (const seen of records) {
      // What the requester can now check: its own shipped request, or a duplicate of one
      // that shipped to everyone (a fix only the original's requester gets is not).
      // A duplicate of the principal's own request is checked on that request, once.
      const end = seen.status === "duplicate" ? survivors?.get(seen.requestId) : undefined;
      const original = end && end.principal !== seen.principal ? end : undefined;
      const checkable = seen.status === "shipped" || (original !== undefined && shippedToAll(original));
      if (!seen.unread && !(checkable && !seen.pickedUp)) continue;
      const fresh = structuredClone(seen);
      fresh.unread = false;
      if (checkable) {
        fresh.pickedUp = true;
        if (original) fresh.originalLiveAt = original.stages.live ?? original.stages.published ?? original.updatedAt;
      }
      fresh.revision = seen.revision + 1;
      if (await this.store.update(fresh, seen.revision)) Object.assign(seen, fresh);
    }
  }

  /**
   * The status object. With submitted, as get returns it, it also carries the request as
   * the requester filed it and the times of its stages (SEP section 6).
   */
  private async toStatus(record: ChangeRequestRecord, options: { submitted?: boolean } = {}): Promise<StatusObject> {
    return (await this.toStatuses([record], options))[0]!;
  }

  /**
   * Status objects for several records at once. Demand is the number of distinct
   * principals among a request and every request merged into it, directly or through a
   * chain. A duplicate's original is the outcome of the request at the end of its chain,
   * read now.
   */
  private async toStatuses(records: ChangeRequestRecord[], options: { submitted?: boolean } = {}): Promise<StatusObject[]> {
    const links = await this.readLinks(records);
    return records.map((r) => this.buildStatus(r, options, links.demand.get(r.requestId) ?? 1, links.original.get(r.requestId)));
  }

  /**
   * What the status objects of these records read through duplicateOf links: each one's
   * demand and, for a duplicate, its original's outcome. Done before an inbox read clears
   * any update, so a failed lookup leaves the update in place.
   */
  private async readLinks(
    records: ChangeRequestRecord[],
  ): Promise<{ demand: Map<string, number>; original: Map<string, OriginalOutcome>; survivor: Map<string, ChangeRequestRecord> }> {
    const merged = await this.mergedInto(records.map((r) => r.requestId));
    const survivors = new Map<string, ChangeRequestRecord | null>();
    const demand = new Map<string, number>();
    const original = new Map<string, OriginalOutcome>();
    // The request at the end of each duplicate's chain, by the duplicate's id.
    const survivor = new Map<string, ChangeRequestRecord>();
    for (const record of records) {
      demand.set(record.requestId, new Set([record.principal, ...(merged.get(record.requestId) ?? []).map((l) => l.principal)]).size);
      if (record.status === "duplicate" && record.duplicateOf) {
        // A chain that loops (back through this record or not) ends nowhere, so one read
        // per survivor serves every duplicate on the page.
        if (!survivors.has(record.duplicateOf)) survivors.set(record.duplicateOf, await this.liveSurvivor(record.duplicateOf));
        const end = survivors.get(record.duplicateOf);
        if (end) {
          original.set(record.requestId, outcomeOf(end));
          survivor.set(record.requestId, end);
        }
      }
    }
    return { demand, original, survivor };
  }

  private buildStatus(record: ChangeRequestRecord, options: { submitted?: boolean }, demand: number, original: OriginalOutcome | undefined): StatusObject {
    const status: StatusObject = {
      requestId: record.requestId,
      title: record.title,
      kind: record.kind,
      status: record.status,
      origin: record.origin,
      about: record.about,
      updatedAt: record.updatedAt,
      demand,
    };
    if (record.message !== undefined) status.message = record.message;
    if (record.resolution) status.resolution = record.resolution;
    if (record.duplicateOf) status.duplicateOf = record.duplicateOf;
    if (original) status.original = original;
    if (record.version) status.version = record.version;
    // While a shipped request waits for its requester's check, carry what the requester
    // asked for, so any later session of that principal can retry the call (SEP section 6).
    // A duplicate whose original shipped to everyone waits for the same check.
    const awaitsCheck =
      record.confirmations.length === 0 &&
      (record.status === "shipped" ||
        (record.status === "duplicate" && original?.status === "shipped" && original.resolution?.availability !== "requester"));
    if (options.submitted || awaitsCheck) {
      status.description = record.description;
      if (record.target) status.target = record.target;
      if (record.acceptanceTests) status.acceptanceTests = record.acceptanceTests;
    } else if (record.target && !isTerminal(record.status)) {
      // An open request names its target, so a later session of the same principal can
      // see it already reported this gap before filing it again (SEP section 9).
      status.target = record.target;
    }
    if (options.submitted) {
      if (record.failureMode !== undefined) status.failureMode = record.failureMode;
      if (record.impact) status.impact = record.impact;
      status.stages = { ...record.stages };
    }
    const latest = record.confirmations.at(-1);
    if (latest) {
      status.confirmation = { outcome: latest.outcome, confirmedAt: latest.confirmedAt };
      if (latest.adopted !== undefined) status.confirmation.adopted = latest.adopted;
      if (latest.evidence !== undefined) status.confirmation.evidence = latest.evidence;
      if (latest.initiatedBy !== undefined) status.confirmation.initiatedBy = latest.initiatedBy;
      if (latest.testedVersion !== undefined) status.confirmation.testedVersion = latest.testedVersion;
    }
    return status;
  }

  private async emit(event: ChangeEvent): Promise<void> {
    for (const listener of [this.onEvent, ...this.listeners]) {
      if (!listener) continue;
      try {
        await listener(event);
      } catch {
        // A failed notification must never fail the request.
      }
    }
  }
}

/** Whether the requester has read that this request went live since cutoff, and has not confirmed it or turned its reminder off. */
function awaitsConfirmation(r: ChangeRequestRecord, cutoff: number): boolean {
  if (r.status !== "shipped" && r.status !== "duplicate") return false;
  if (!r.pickedUp || r.unread || r.confirmReminderOff || r.confirmations.length > 0) return false;
  if (r.status === "duplicate" && !r.originalLiveAt) return false;
  const live = Date.parse(r.status === "duplicate" ? r.originalLiveAt! : r.stages.live ?? r.stages.published ?? r.updatedAt);
  return !Number.isNaN(live) && live >= cutoff;
}

/** How long after a reminder no other is sent, while its call may still be writing. */
const REMINDER_SETTLE_MS = 60_000;

/** Whether no reminder has covered this request since quiet. */
function remindable(r: ChangeRequestRecord, quiet: number): boolean {
  return !r.confirmRemindedAt || Date.parse(r.confirmRemindedAt) <= quiet;
}

/**
 * For each duplicate whose chain is sound (it ends at a request that exists and is not a
 * duplicate): that request, and how many links away it is. Duplicates in or leading to a
 * circle, or to a request that does not exist, are left out.
 */
function chainEnds(next: Map<string, string | undefined>, exists: Set<string>): Map<string, { id: string; links: number }> {
  const ends = new Map<string, { id: string; links: number } | null>();
  for (const start of next.keys()) {
    if (ends.has(start)) continue;
    const path: string[] = [];
    const onPath = new Set<string>();
    let id: string | undefined = start;
    while (id !== undefined && next.has(id) && !ends.has(id) && !onPath.has(id)) {
      onPath.add(id);
      path.push(id);
      id = next.get(id);
    }
    // Where the walk stopped: a chain already worked out, a request that is no duplicate, or nowhere.
    let end: { id: string; links: number } | null = null;
    if (id !== undefined && !onPath.has(id)) {
      if (next.has(id)) end = ends.get(id) ?? null;
      else if (exists.has(id)) end = { id, links: 0 };
    }
    for (let i = path.length - 1; i >= 0; i -= 1) {
      end = end && { id: end.id, links: end.links + 1 };
      ends.set(path[i]!, end);
    }
  }
  const sound = new Map<string, { id: string; links: number }>();
  for (const [id, end] of ends) if (end) sound.set(id, end);
  return sound;
}

/** Whether a request shipped to every caller, so the requester of a duplicate of it can check the change. */
function shippedToAll(record: ChangeRequestRecord): boolean {
  return record.status === "shipped" && record.resolution?.availability !== "requester";
}

/** What a duplicate shows of the request it was merged into: its outcome, never its content. */
function outcomeOf(record: ChangeRequestRecord): OriginalOutcome {
  const outcome: OriginalOutcome = { status: record.status, updatedAt: record.updatedAt };
  if (record.resolution) outcome.resolution = record.resolution;
  if (record.version) outcome.version = record.version;
  return outcome;
}

/** Changes feed cursors: the offset, and the newest seq when the run of pages began. */
/** Breaking and deprecated entries: the ones the changes notice counts (SEP section 12). */
function countsForNotice(c: ChangeRecord): boolean {
  return c.breaking === true || c.type === "deprecated";
}

/** Names one caller's query, so a feed cursor is honored only on the query that made it. */
function feedRunKey(who: string | null, sinceVersion: string | undefined, since: string | undefined, limit: number): string {
  return createHash("sha256")
    .update(JSON.stringify([who ?? "", sinceVersion ?? null, since ?? null, limit]))
    .digest("base64url")
    .slice(0, 16);
}

interface FeedCursor {
  offset: number;
  /** The newest seq the caller could see when the run began. */
  top: number;
  /** feedRunKey of the run's caller and query. */
  key: string;
  sinceVersion?: string | undefined;
  since?: string | undefined;
  limit: number;
  /** The feed ceiling the run began with (null: everything hidden), when the server has one. */
  ceiling?: string | null;
}

function encodeFeedCursor(c: FeedCursor): string {
  const body: Record<string, unknown> = { o: c.offset, t: c.top, k: c.key, l: c.limit };
  if (c.sinceVersion !== undefined) body.v = c.sinceVersion;
  if (c.since !== undefined) body.s = c.since;
  if (c.ceiling !== undefined) body.c = c.ceiling;
  return Buffer.from(JSON.stringify(body), "utf8").toString("base64url");
}

/** The cursor's run, or null for a cursor this version did not give out (including older versions' cursors). */
function decodeFeedCursor(cursor: string): FeedCursor | null {
  try {
    const p = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<string, unknown>;
    const count = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0;
    const text = (v: unknown) => v === undefined || (typeof v === "string" && v !== "");
    if (!count(p.o) || !count(p.t) || !count(p.l) || typeof p.k !== "string" || !text(p.v) || !text(p.s)) return null;
    if (p.c !== undefined && p.c !== null && (typeof p.c !== "string" || p.c === "")) return null;
    return {
      offset: p.o as number,
      top: p.t as number,
      key: p.k,
      sinceVersion: p.v as string | undefined,
      since: p.s as string | undefined,
      limit: p.l as number,
      ...(p.c !== undefined ? { ceiling: p.c as string | null } : {}),
    };
  } catch {
    return null;
  }
}

/** markSeen: absent or true marks updates seen; false leaves them unread; anything else is refused. */
function markSeenOption(value: unknown): boolean {
  if (value === undefined || value === true) return true;
  if (value === false) return false;
  throw new ChangeRequestError("invalid_params", "markSeen must be true or false.");
}
