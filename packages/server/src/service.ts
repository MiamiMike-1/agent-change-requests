import { randomBytes, timingSafeEqual } from "node:crypto";
import { ChangeRequestError } from "./errors.js";
import { canTransition, isTerminal } from "./lifecycle.js";
import { computeScorecard, computeServerScorecard, type Scorecard, type ScorecardOptions, type ServerScorecard, type ServerScorecardOptions } from "./scorecard.js";
import { decodeCursor, encodeCursor, isChangeFeedStore, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, type ChangeFeedStore, type ChangeRequestStore } from "./store.js";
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

  /** Whether this service answers changes() (SEP section 12). */
  get changesEnabled(): boolean {
    return this.feed !== undefined;
  }

  async submit(principal: string | null | undefined, input: unknown): Promise<SubmitResult> {
    const anonymous = !principal && this.anonymous;
    const who = anonymous ? ANONYMOUS_PRINCIPAL : this.requirePrincipal(principal);
    const params = validateSubmit(input, { kinds: this.kinds, acceptanceTests: this.acceptanceTests });

    const existing = await this.store.findByIdempotencyKey(who, params.idempotencyKey);
    if (existing) return this.replay(existing, params, anonymous);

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
      if (raced) return this.replay(raced, params, anonymous);
      throw error;
    }
    if (!inserted) {
      // The same key may have taken the last slot a moment ago: answer as for a retry.
      const raced = await this.store.findByIdempotencyKey(who, params.idempotencyKey);
      if (raced) return this.replay(raced, params, anonymous);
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
  private replay(existing: ChangeRequestRecord, params: SubmitInput, anonymous: boolean): SubmitResult {
    if (anonymous) {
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
   * Reads one of the caller's own requests and clears its update. With a ticket, reads
   * the one anonymous request the ticket was issued for, whoever calls.
   */
  async get(principal: string | null | undefined, requestId: string, ticket?: string): Promise<StatusObject> {
    if (ticket !== undefined) return this.getByTicket(requestId, ticket);
    const who = this.requireInbox(principal);
    const record = await this.ownRecord(who, requestId);
    await this.markSeen([record]);
    return this.toStatus(record, { submitted: true });
  }

  /** The caller's inbox. Reading a page clears the updates of the requests on it. */
  async list(principal: string | null | undefined, query: unknown = {}): Promise<Page<StatusObject>> {
    const who = this.requireInbox(principal);
    const page = await this.store.list(who, validateListQuery(query));
    await this.markSeen(page.items);
    const result: Page<StatusObject> = { items: page.items.map((r) => this.toStatus(r)) };
    if (page.nextCursor) result.nextCursor = page.nextCursor;
    return result;
  }

  async withdraw(principal: string | null | undefined, requestId: string): Promise<StatusObject> {
    const who = this.requireInbox(principal);
    const at = this.now().toISOString();
    const record = await this.mutate(requestId, (r) => {
      this.assertOwner(who, r);
      if (isTerminal(r.status)) {
        throw new ChangeRequestError("terminal_status", `This request is already ${r.status}.`);
      }
      r.status = "withdrawn";
      r.updatedAt = at;
      r.unread = false;
    });
    await this.updateDuplicates(record, at);
    await this.emit({ type: "withdrawn", requestId, principal: who, status: "withdrawn", at });
    return this.toStatus(record);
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
      if (r.status !== "shipped" && !(r.status === "duplicate" && r.original?.status === "shipped")) {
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
    return this.toStatus(record);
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
      const newest = (await this.feed.listChanges())[0]?.seq ?? 0;
      await this.feed.putReader({ principal, seenSeq: newest, muted: false });
      return 0;
    }
    if (reader.muted) return 0;
    const unread = await this.feed.listChanges(reader.seenSeq);
    return unread.filter((c) => this.visibleTo(c, principal) && (c.breaking || c.type === "deprecated")).length;
  }

  /**
   * How many of this principal's shipped requests it has read but not confirmed, within
   * confirmReminderDays of going live (SEP section 7, the reminder after pickup). A request
   * whose update is still unread is left out, because the update notice already covers it.
   * 0 for anonymous callers, shared credentials, and when the reminder is off.
   */
  async pendingConfirmations(principal: string | null | undefined): Promise<number> {
    if (this.confirmReminderDays === 0 || !this.hasInbox(principal)) return 0;
    return (await this.awaitingConfirmation(principal)).length;
  }

  /**
   * Stops the reminder for the shipped requests it counts now (SEP section 7: the
   * principal can turn the notice off). Requests that ship later can still be counted.
   * Returns how many requests it covered.
   */
  async dismissConfirmReminder(principal: string | null | undefined): Promise<number> {
    const who = this.requireInbox(principal);
    const due = await this.awaitingConfirmation(who);
    for (const record of due) {
      await this.mutate(record.requestId, (r) => {
        r.confirmReminderOff = true;
      });
    }
    return due.length;
  }

  private async awaitingConfirmation(principal: string): Promise<ChangeRequestRecord[]> {
    const cutoff = this.now().getTime() - this.confirmReminderDays * 86_400_000;
    const due: ChangeRequestRecord[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.store.list(principal, { status: ["shipped"], limit: 100, order: "created", ...(cursor ? { cursor } : {}) });
      for (const r of page.items) {
        if (!r.pickedUp || r.unread || r.confirmReminderOff || r.confirmations.length > 0) continue;
        const live = Date.parse(r.stages.live ?? r.stages.published ?? r.updatedAt);
        if (Number.isNaN(live) || live < cutoff) continue;
        due.push(r);
      }
      cursor = page.nextCursor;
    } while (cursor);
    return due;
  }

  /**
   * The reminder count to put on this result: pendingConfirmations, but at most once per
   * confirmReminderEveryHours, unless a request is due that has not been in a reminder
   * yet. Records when it was sent.
   */
  private async confirmReminderDue(principal: string | null | undefined): Promise<number> {
    if (this.confirmReminderDays === 0 || !this.hasInbox(principal)) return 0;
    const due = await this.awaitingConfirmation(principal);
    if (due.length === 0) return 0;
    const now = this.now();
    if (this.confirmReminderEveryHours > 0) {
      const quiet = now.getTime() - this.confirmReminderEveryHours * 3_600_000;
      const fresh = due.some((r) => !r.confirmRemindedAt || Date.parse(r.confirmRemindedAt) <= quiet);
      if (!fresh) return 0;
      const at = now.toISOString();
      for (const record of due) {
        // One attempt, and a lost race is left alone: the call that won it wrote the
        // same thing, and a notice must never fail the work it rides on.
        try {
          const expected = record.revision;
          await this.store.update({ ...record, confirmRemindedAt: at, revision: expected + 1 }, expected);
        } catch {
          // The count is still sent. The next due call writes the time.
        }
      }
    }
    return due.length;
  }

  /** All notice counts for one result. The reminder to confirm follows its cadence. */
  async notices(principal: string | null | undefined): Promise<NoticeCounts> {
    return {
      updates: await this.pendingUpdates(principal),
      unconfirmed: await this.confirmReminderDue(principal),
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
    const reader = (await this.feed.getReader(who)) ?? { principal: who, seenSeq: 0, muted: false };
    await this.feed.putReader({ ...reader, muted: !enabled });
  }

  /**
   * The changes feed (SEP section 12): what shipped after sinceVersion or since, newest
   * first. Needs no authenticated principal. A principal sees changes for everyone plus
   * those released to it alone, and only its own changeRequestIds. Reading marks the
   * feed as read for the changes notice.
   */
  async changes(principal: string | null | undefined, query: ChangesQuery = {}): Promise<ChangesPage> {
    if (!this.feed) throw new ChangeRequestError("invalid_params", "This server has no changes feed.");
    if (query.sinceVersion !== undefined && query.since !== undefined) {
      throw new ChangeRequestError("invalid_params", "Pass sinceVersion or since, not both.");
    }
    if (query.sinceVersion !== undefined && (typeof query.sinceVersion !== "string" || query.sinceVersion === "")) {
      throw new ChangeRequestError("invalid_params", "sinceVersion must be a version string.");
    }
    if (query.since !== undefined && (typeof query.since !== "string" || Number.isNaN(Date.parse(query.since)))) {
      throw new ChangeRequestError("invalid_params", "since must be an ISO 8601 time.");
    }
    if (query.cursor !== undefined && typeof query.cursor !== "string") {
      throw new ChangeRequestError("invalid_params", "cursor must be a string.");
    }
    if (query.limit !== undefined && (typeof query.limit !== "number" || !Number.isInteger(query.limit))) {
      throw new ChangeRequestError("invalid_params", "limit must be an integer.");
    }
    // Shared credentials and anonymous callers see only what everyone sees.
    const who = this.hasInbox(principal) ? principal : null;
    const all = await this.feed.listChanges();
    const sinceMs = query.since !== undefined ? Date.parse(query.since) : undefined;
    const matching = all
      .filter((c) => this.visibleTo(c, who))
      .filter((c) => query.sinceVersion === undefined || this.compare(c.version, query.sinceVersion) > 0)
      .filter((c) => sinceMs === undefined || Date.parse(c.publishedAt) > sinceMs)
      .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt) || b.seq - a.seq);

    const limit = Math.min(Math.max(query.limit ?? DEFAULT_PAGE_SIZE, 1), MAX_PAGE_SIZE);
    const offset = decodeCursor(query.cursor);
    const page: ChangesPage = {
      currentVersion: this.currentVersion(all),
      changes: matching.slice(offset, offset + limit).map((c) => this.toEntry(c, who)),
    };
    if (offset + limit < matching.length) page.nextCursor = encodeCursor(offset + limit);

    if (who) {
      const newest = all[0]?.seq ?? 0;
      const reader = (await this.feed.getReader(who)) ?? { principal: who, seenSeq: 0, muted: false };
      if (newest > reader.seenSeq) await this.feed.putReader({ ...reader, seenSeq: newest });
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
    return this.toStatus(record);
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

    await this.updateDuplicates(record, now);
    await this.emit({ type: "status_changed", requestId, principal: record.principal, status: record.status, at: now });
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
    return this.toStatus(record, { submitted: true });
  }

  private visibleTo(change: ChangeRecord, principal: string | null): boolean {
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
   * Marks a request a duplicate. A merge touches several records and stores have no
   * transaction across them, so it runs in steps that can each be retried: the survivor
   * first lists the request (checked inside its own write, so it is still open), then the
   * request is marked, then every request up the chain takes over its demand and its own
   * duplicates. Sending the same transition again after a failure finishes the merge.
   */
  private async mergeDuplicate(requestId: string, input: TransitionInput, stageAt: string, now: string): Promise<ChangeRequestRecord> {
    if (!input.duplicateOf || input.duplicateOf === requestId) {
      throw new ChangeRequestError("invalid_params", "A duplicate needs duplicateOf naming another request.");
    }
    const current = await this.store.get(requestId);
    if (!current) throw new ChangeRequestError("not_found", "No such request.");

    // Already marked: the same merge sent again finishes it, whatever happened to its
    // survivor since. A merge into anything else is refused.
    if (current.status === "duplicate" && current.duplicateOf) {
      const was = await this.liveSurvivor(current.duplicateOf);
      const asked = current.duplicateOf === input.duplicateOf ? was : await this.liveSurvivor(input.duplicateOf);
      if (!was || !asked || was.requestId !== asked.requestId) {
        throw new ChangeRequestError("terminal_status", "This request is already duplicate.");
      }
      return this.finishMerge(current, now);
    }

    const survivor = await this.resolveSurvivor(input.duplicateOf, requestId);
    this.checkTransition(current, "duplicate");
    const claimed = await this.claimDuplicate(survivor.requestId, requestId);
    let marked: ChangeRequestRecord;
    try {
      marked = await this.mutate(requestId, (r) => {
        this.checkTransition(r, input.status);
        this.applyTransition(r, input, stageAt, now);
        r.duplicateOf = survivor.requestId;
        r.original = outcomeOf(claimed);
      });
    } catch (error) {
      // The same merge sent twice at once: the other one marked it, so finish that one.
      const latest = await this.store.get(requestId);
      if (latest?.status === "duplicate" && latest.duplicateOf === survivor.requestId) return this.finishMerge(latest, now);
      await this.unclaimDuplicate(survivor.requestId, requestId);
      throw error;
    }
    // Merges running at once in a circle (A into B and B into A, or longer) would leave no
    // survivor: one whose chain comes back to itself undoes its mark. This is checked on the
    // chain itself, not on the survivor's list, which can hold a claim that never finished.
    if (!(await this.liveSurvivor(survivor.requestId))) {
      await this.mutate(requestId, (r) => {
        if (r.status !== "duplicate" || r.duplicateOf !== survivor.requestId) return;
        r.status = current.status;
        r.unread = current.unread;
        r.updatedAt = now;
        for (const field of ["message", "resolution", "version", "duplicateOf", "original"] as const) {
          if (current[field] === undefined) delete r[field];
          else (r as unknown as Record<string, unknown>)[field] = current[field];
        }
      });
      await this.unclaimDuplicate(survivor.requestId, requestId);
      // Another call may have finished this merge before it was undone.
      for (let id: string | undefined = survivor.requestId, n = 0; id && n < MAX_CHAIN; n += 1) {
        await this.pruneDemand(id, [requestId]);
        const next: ChangeRequestRecord | null = await this.store.get(id);
        id = next?.status === "duplicate" && next.duplicateOf !== survivor.requestId ? next.duplicateOf : undefined;
      }
      throw new ChangeRequestError("invalid_transition", "duplicateOf leads back to this request.");
    }
    return this.finishMerge(marked, now);
  }

  /**
   * The last steps of a merge, safe to repeat: every request up the chain from the
   * request's survivor takes over its demand (distinct principals, never submissions) and
   * lists it and its own duplicates, so a later change to the live survivor reaches them.
   * Then the request, and its duplicates, take the live survivor's outcome.
   */
  private async finishMerge(marked: ChangeRequestRecord, now: string): Promise<ChangeRequestRecord> {
    // Finish only a merge that still stands and leads to a live survivor: another call may
    // have undone it, or be about to, because it closed a circle.
    const record = await this.store.get(marked.requestId);
    if (!record || record.status !== "duplicate" || !record.duplicateOf || record.duplicateOf !== marked.duplicateOf) {
      throw new ChangeRequestError("invalid_transition", "The merge was undone: duplicateOf led back to this request.");
    }
    if (!(await this.liveSurvivor(record.duplicateOf))) {
      throw new ChangeRequestError("invalid_transition", "duplicateOf leads back to this request.");
    }
    const ids = [record.requestId, ...(record.duplicates ?? [])];
    const seen = new Set<string>([record.requestId]);
    let live: ChangeRequestRecord | undefined;
    for (let id = record.duplicateOf; id && !seen.has(id) && seen.size <= MAX_CHAIN; ) {
      seen.add(id);
      const s = await this.mutate(id, (s) => {
        for (const p of record.demandFrom) if (!s.demandFrom.includes(p)) s.demandFrom.push(p);
        const missing = ids.filter((d) => d !== s.requestId && !s.duplicates?.includes(d));
        if (missing.length) s.duplicates = [...(s.duplicates ?? []), ...missing];
      });
      if (s.status === "duplicate" && s.duplicateOf) {
        id = s.duplicateOf;
        continue;
      }
      live = s;
      break;
    }
    // Checked again after the demand went up: a merge undone meanwhile takes it back out.
    const still = await this.store.get(record.requestId);
    if (!still || still.status !== "duplicate" || still.duplicateOf !== record.duplicateOf || !(await this.liveSurvivor(record.duplicateOf))) {
      for (const id of seen) if (id !== record.requestId) await this.pruneDemand(id, ids);
      throw new ChangeRequestError("invalid_transition", "The merge was undone: duplicateOf led back to this request.");
    }
    let result = record;
    if (live) {
      const outcome = outcomeOf(live);
      result = await this.mutate(record.requestId, (r) => {
        if (r.status !== "duplicate" || JSON.stringify(r.original) === JSON.stringify(outcome)) return;
        r.original = outcome;
        r.unread = true;
        r.updatedAt = now;
      });
    }
    await this.updateDuplicates(result, now);
    // Sent again when a retry finishes a merge: a listener may get it twice, never not at all.
    await this.emit({ type: "status_changed", requestId: result.requestId, principal: result.principal, status: result.status, at: now });
    return result;
  }

  /** The open (or shipped) request at the end of a duplicate chain, or null if there is none. */
  private async liveSurvivor(startId: string): Promise<ChangeRequestRecord | null> {
    const seen = new Set<string>();
    for (let id: string | undefined = startId; id && !seen.has(id) && seen.size < MAX_CHAIN; ) {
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

  /**
   * The first step of a merge: the survivor lists the request, checked inside its own
   * write so it cannot have been merged away or closed meanwhile. Returns the survivor as
   * written. A listed request that is not (yet) a duplicate is left alone by updateDuplicates.
   */
  private async claimDuplicate(survivorId: string, requestId: string): Promise<ChangeRequestRecord> {
    return this.mutate(survivorId, (s) => {
      if (s.status === "duplicate" || s.status === "declined" || s.status === "withdrawn") {
        throw new ChangeRequestError("terminal_status", `duplicateOf names a ${s.status} request.`);
      }
      if (!s.duplicates?.includes(requestId)) s.duplicates = [...(s.duplicates ?? []), requestId];
    });
  }

  /**
   * Takes a request off a survivor's list when its mark was refused, unless it has since
   * become a duplicate of that survivor after all. Best effort: a listed request that is
   * not a duplicate is left alone by updateDuplicates.
   */
  private async unclaimDuplicate(survivorId: string, requestId: string): Promise<void> {
    try {
      const latest = await this.store.get(requestId);
      if (latest?.status === "duplicate" && latest.duplicateOf === survivorId) return;
      await this.mutate(survivorId, (s) => {
        if (!s.duplicates?.includes(requestId)) return;
        s.duplicates = s.duplicates.filter((id) => id !== requestId);
        if (s.duplicates.length === 0) delete s.duplicates;
      });
    } catch {
      // Left listed.
    }
  }

  /**
   * Gives every request merged into this one its new outcome and an inbox update, so each
   * duplicate's requester learns what became of the original (SEP section 6).
   */
  private async updateDuplicates(record: ChangeRequestRecord, at: string): Promise<void> {
    const outcome = record.status === "duplicate" ? record.original : outcomeOf(record);
    if (!outcome) return;
    for (const id of record.duplicates ?? []) {
      try {
        // Only a request whose chain leads here: a listing left from a merge that never
        // finished must not give another survivor's duplicate this outcome.
        const listed = await this.store.get(id);
        if (!listed || listed.status !== "duplicate" || !listed.duplicateOf) continue;
        if (!(await this.chainReaches(listed.duplicateOf, record.requestId))) continue;
        await this.mutate(id, (d) => {
          if (d.status !== "duplicate" || d.duplicateOf !== listed.duplicateOf) return;
          d.original = outcome;
          d.unread = true;
          d.updatedAt = at;
        });
      } catch (error) {
        if (!(error instanceof ChangeRequestError && error.reason === "not_found")) throw error;
      }
    }
  }

  /**
   * Takes out of a survivor's demand the principals of listed requests that are not, or
   * no longer, its duplicates, unless the survivor's own requester or one of its real
   * duplicates has the same principal. Best effort.
   */
  private async pruneDemand(id: string, also: string[] = []): Promise<void> {
    try {
      const s = await this.store.get(id);
      const listed = [...new Set([...(s?.duplicates ?? []), ...also])].filter((d) => d !== id);
      if (!s || !listed.length) return;
      const keep = new Set<string>([s.principal]);
      const drop = new Set<string>();
      for (const d of listed) {
        const r = await this.store.get(d);
        if (!r) continue;
        const real = r.status === "duplicate" && r.duplicateOf !== undefined && (await this.chainReaches(r.duplicateOf, id));
        (real ? keep : drop).add(r.principal);
      }
      const gone = [...drop].filter((p) => !keep.has(p));
      if (!gone.length) return;
      await this.mutate(id, (x) => {
        x.demandFrom = x.demandFrom.filter((p) => !gone.includes(p));
      });
    } catch {
      // Left as it was.
    }
  }

  /** True when following duplicateOf from startId reaches targetId. */
  private async chainReaches(startId: string, targetId: string): Promise<boolean> {
    const seen = new Set<string>();
    for (let id: string | undefined = startId; id && !seen.has(id) && seen.size < MAX_CHAIN; ) {
      if (id === targetId) return true;
      seen.add(id);
      const r = await this.store.get(id);
      id = r?.status === "duplicate" ? r.duplicateOf : undefined;
    }
    return false;
  }

  /** Follows duplicateOf to the open (or shipped) request that will carry the demand. */
  private async resolveSurvivor(startId: string, requestId: string): Promise<ChangeRequestRecord> {
    let id = startId;
    const seen = new Set<string>();
    for (let hops = 0; hops < MAX_CHAIN && !seen.has(id); hops += 1) {
      seen.add(id);
      if (id === requestId) throw new ChangeRequestError("invalid_params", "A request cannot be a duplicate of itself.");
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

  private async markSeen(records: ChangeRequestRecord[]): Promise<void> {
    for (const seen of records) {
      if (!seen.unread && !(seen.status === "shipped" && !seen.pickedUp)) continue;
      const fresh = await this.mutate(seen.requestId, (r) => {
        r.unread = false;
        if (r.status === "shipped") r.pickedUp = true;
      });
      Object.assign(seen, fresh);
    }
  }

  /**
   * The status object. With submitted, as get returns it, it also carries the request as
   * the requester filed it and the times of its stages (SEP section 6).
   */
  private toStatus(record: ChangeRequestRecord, options: { submitted?: boolean } = {}): StatusObject {
    const status: StatusObject = {
      requestId: record.requestId,
      title: record.title,
      kind: record.kind,
      status: record.status,
      origin: record.origin,
      about: record.about,
      updatedAt: record.updatedAt,
      demand: record.demandFrom.length,
    };
    if (record.message !== undefined) status.message = record.message;
    if (record.resolution) status.resolution = record.resolution;
    if (record.duplicateOf) status.duplicateOf = record.duplicateOf;
    if (record.original) status.original = { ...record.original };
    if (record.version) status.version = record.version;
    // While a shipped request waits for its requester's check, carry what the requester
    // asked for, so any later session of that principal can retry the call (SEP section 6).
    if (options.submitted || (record.status === "shipped" && record.confirmations.length === 0)) {
      status.description = record.description;
      if (record.target) status.target = record.target;
      if (record.acceptanceTests) status.acceptanceTests = record.acceptanceTests;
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

/** What a duplicate shows of the request it was merged into: its outcome, never its content. */
function outcomeOf(record: ChangeRequestRecord): OriginalOutcome {
  const outcome: OriginalOutcome = { status: record.status, updatedAt: record.updatedAt };
  if (record.resolution) outcome.resolution = record.resolution;
  if (record.version) outcome.version = record.version;
  return outcome;
}
