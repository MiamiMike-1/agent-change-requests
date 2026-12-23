/**
 * Relays requests about an extension itself (SEP section 3, target type extension)
 * to that extension's maintainers, and carries their answer back into the requester's
 * inbox. A server receives these requests like any other; the relay is what gets them
 * one level up, to the people who can change the standard or its SDKs.
 */
import { createHash, randomUUID } from "node:crypto";
import { ChangeRequestError } from "./errors.js";
import { isTerminal } from "./lifecycle.js";
import { LIMITS, pickImpact, pickTarget, stableJson } from "./validate.js";
import { compareVersions } from "./versions.js";
import type { ChangeRequestService } from "./service.js";
import { SPEC_VERSION, isChangeRequestsName } from "./types.js";
import type { ChangeEvent, ChangeRequestRecord, Evidence, Impact, Kind, Target, UpstreamLink } from "./types.js";

/**
 * What the relay sends upstream. It is deliberately smaller than the stored record:
 * no principal, no context (goal, workaround, attempts), and no acceptance tests,
 * because those can carry details of the requester's own work. See SEP section 9.
 */
export interface UpstreamRequest {
  requestId: string;
  kind: Kind;
  title: string;
  description: string;
  target?: Target;
  failureMode?: string;
  impact?: Impact;
  /**
   * The relaying server's name, present only when its operator set serverName. Sinks send
   * it as a label so maintainers can see where requests come from.
   */
  server?: string;
  /**
   * The idempotency key for this copy, set by UpstreamRelay: random, and the same on every
   * retry. A sink that files with an idempotency key should use it.
   */
  key?: string;
  submittedAt: string;
}

/**
 * Thrown by a sink when the place refused this one request for good, for example because
 * a field is invalid there or the kind is not accepted. forwardPending() reports it and goes
 * on with the next request. Any other error from a sink is taken to mean the place cannot be
 * reached for now, and that sink's other requests wait for the next run.
 */
export class UpstreamRejectedError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "UpstreamRejectedError";
  }
}

/** Thrown by the relay when it has forwarded maxPerDay requests in the last 24 hours. */
export class RelayCapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RelayCapError";
  }
}

/** The maintainers' answer, as the sink reads it. */
export type UpstreamState =
  | { state: "open" }
  | { state: "shipped"; url?: string; at?: string }
  | { state: "declined"; reason: string; url?: string };

/**
 * What a relaying server tells the maintainers about a fix it has checked itself. It
 * carries no identity, and the note is the server's own words, never a requester's.
 */
export interface UpstreamConfirmation {
  outcome: "pass" | "fail";
  evidence?: Evidence;
  testedVersion?: string;
  note?: string;
}

/** One entry of an extension's revision feed, as the sink reads it. */
export interface UpstreamRevision {
  version: string;
  type: string;
  breaking: boolean;
  summary: string;
  publishedAt?: string;
  changelogUri?: string;
}

/** Revisions of one extension that are newer than the one this server implements. */
export interface RevisionNotice {
  /** The extension identifier the sink is registered under. */
  extension: string;
  /** The revision this server implements. */
  implemented: string;
  /** The newest revision the maintainers have published. */
  latest: string;
  /** How many of the entries are breaking. */
  breaking: number;
  /** Newest first. */
  revisions: UpstreamRevision[];
}

/** What the relay remembers about one extension's revision feed. */
export interface RevisionCheck {
  /** When the extension's revision was last read, from an answer or from the feed. */
  at: string;
  /** The newest revision the operator was told about. */
  latest?: string;
}

/** Keeps a RevisionCheck per extension identifier. */
export interface RevisionState {
  get(extension: string): Promise<RevisionCheck | undefined> | RevisionCheck | undefined;
  set(extension: string, check: RevisionCheck): Promise<void> | void;
}

/**
 * Wraps a sink to change how it forwards or polls, and keeps everything else the
 * sink does, such as its revision check and scored. A wrapper written by hand that has
 * only forward and poll turns the revision check off without saying so, and leaves the
 * scorecard's relayed counts unknown unless it sets scored.
 */
export function wrapSink(sink: UpstreamSink, overrides: Partial<Pick<UpstreamSink, "forward" | "poll">>): UpstreamSink {
  const wrapped: UpstreamSink = {
    ...(sink.scored === undefined ? {} : { scored: sink.scored }),
    forward: overrides.forward ?? ((request) => sink.forward(request)),
    poll: overrides.poll ?? ((ref) => sink.poll(ref)),
  };
  if (sink.find) wrapped.find = (request) => sink.find!(request);
  if (sink.confirm) wrapped.confirm = (ref, confirmation) => sink.confirm!(ref, confirmation);
  if (sink.revisionsSince) wrapped.revisionsSince = (since) => sink.revisionsSince!(since);
  if (sink.takeRevision) wrapped.takeRevision = () => sink.takeRevision!();
  if (sink.takeRevisionSeen) wrapped.takeRevisionSeen = () => sink.takeRevisionSeen!();
  return wrapped;
}

/** Somewhere a relayed request lands, such as an issue tracker. */
export interface UpstreamSink {
  /**
   * True when the place keeps its own scorecard, as a maintainers' endpoint does, so a
   * forwarded request is counted there as well as here. False for a mirror, such as an
   * issue tracker, which counts nothing. Left unset, the relay cannot tell, and the
   * scorecard leaves its relayed counts out (SEP section 13) until the operator says.
   */
  readonly scored?: boolean;
  forward(request: UpstreamRequest): Promise<{ ref: string; url?: string }>;
  /**
   * Optional (0.32.0). Looks for a copy of this request the place already has, by
   * request.key, and returns its reference, or null when there is none. The relay asks
   * before it forwards again after a forward whose outcome it never learned (the place
   * took the request, and the answer or the write of the link was lost). A sink whose
   * place files by idempotency key needs none: forward() there returns the first copy. A
   * sink without it, at a place without idempotency, can file such a request twice.
   */
  find?(request: UpstreamRequest): Promise<{ ref: string; url?: string } | null>;
  poll(ref: string): Promise<UpstreamState>;
  /**
   * Optional. Tells the place whether a shipped change worked, for one relayed request
   * (SEP sections 3 and 11). A sink without it cannot carry a confirmation.
   */
  confirm?(ref: string, confirmation: UpstreamConfirmation): Promise<void>;
  /**
   * Optional. The extension's revisions after sinceVersion, newest first, for a place
   * that publishes them (SEP section 1). A sink without it is never asked.
   */
  revisionsSince?(sinceVersion: string): Promise<UpstreamRevision[]>;
  /**
   * Optional. The revision the place named on answers read since the last call, then
   * forgotten. When it is no newer than this server's, the relay skips revisionsSince.
   */
  takeRevision?(): string | undefined;
  /**
   * Optional. Like takeRevision, with when that revision was read. The relay prefers it: an
   * answer that says the maintainers have not moved then only counts from when it was read,
   * so an old one never stands in for a fresh check.
   */
  takeRevisionSeen?(): { revision: string; at: string } | undefined;
}

export interface UpstreamRelayOptions {
  service: ChangeRequestService;
  /**
   * Where each extension's maintainers accept requests, keyed by extension identifier,
   * for example { "com.example/change-requests": sink }. A request with
   * target type extension goes to the sink for its target.name, except a request about
   * the change requests extension when extensionId is set: that one goes to the sink
   * under extensionId, whatever identifier it names. Extensions with no entry are not
   * relayed.
   */
  sinks: Record<string, UpstreamSink>;
  /**
   * The identifier this server uses for the change requests extension. When set, a
   * request marked about "spec" goes to that extension's sink even when it names no
   * extension target (for example one that targets a change_requests tool), or names
   * the change requests extension under another vendor's prefix. New requests about the
   * extension go only to that sink; a sink under another identifier for it only follows
   * requests already forwarded under that identifier.
   */
  extensionId?: string;
  /**
   * A name for this server, sent to the maintainers with each relayed request as
   * relayedBy (SEP section 3). Leave it out, the default, to relay without saying who
   * you are: nothing that names this server is then sent. Only a maintainers' endpoint (a
   * sink with scored true, such as ChangeRequestsEndpointSink) is given the name. Any other
   * sink, such as GitHubIssueSink or one of your own, may publish what it gets and is not.
   */
  serverName?: string;
  /**
   * Most requests to forward in 24 hours, across all principals. Default 20. Requests
   * over the cap stay on this server, and forward() can send them later. 0 turns it off.
   */
  maxPerDay?: number;
  /**
   * How long a worker's claim on a request holds, in minutes. Default 10. Relays that share
   * one store (several processes, or serverless instances) each claim a request in the
   * store before sending it, so only one sends. A worker that stops mid-forward holds the
   * request this long before another takes it over; set it above the sink's slowest answer.
   */
  claimMinutes?: number;
  /**
   * The revision this server implements of each extension it relays for, keyed like
   * sinks. sync() asks each sink for revisions newer than this one (SEP section 1).
   * The sink registered under extensionId defaults to this package's SPEC_VERSION; a
   * server with its own implementation of the extension sets its own revision here.
   * Extensions with no revision are not checked, and false turns one check off.
   */
  implemented?: Record<string, string | false>;
  /**
   * Called from sync() for each extension with revisions newer than the one this
   * server implements, so the operator can be told. It is called when a newer revision
   * is first seen, and then about once per revisionCheckEveryHours until the server
   * catches up.
   */
  onRevisions?: (notice: RevisionNotice) => void | Promise<void>;
  /**
   * How often to read an extension's revision feed when nothing else says it moved
   * (SEP section 1). Default 168, a week. An answer that names a newer revision is
   * followed up at once. 0 reads the feed on every sync.
   */
  revisionCheckEveryHours?: number;
  /**
   * Where the relay keeps the time of its last check per extension. Default: in
   * memory. A host that keeps nothing between runs passes a place that lasts, such as
   * a row in its own database, or the feed is read on every run.
   */
  revisionState?: RevisionState;
  /**
   * Called when a forward or a sync step fails. The relay never fails a submit. For a
   * failed revision check, requestId is "revisions:" followed by the extension.
   */
  onError?: (error: unknown, requestId: string) => void;
  now?: () => Date;
}

export interface SyncReport {
  checked: number;
  shipped: string[];
  declined: string[];
  /** One entry per extension that has revisions newer than the one this server implements. */
  revisions: RevisionNotice[];
}

export function upstreamRequest(record: ChangeRequestRecord, serverName?: string): UpstreamRequest {
  const out: UpstreamRequest = {
    requestId: record.requestId,
    kind: record.kind,
    title: record.title,
    description: record.description,
    submittedAt: record.createdAt,
  };
  // Rebuilt field by field, so a key the requester added inside target or impact is
  // never sent upstream. Records stored before 0.6.1 can still hold such keys.
  if (record.target) out.target = pickTarget(record.target);
  if (record.failureMode !== undefined) out.failureMode = record.failureMode;
  if (record.impact) out.impact = pickImpact(record.impact);
  if (serverName) out.server = serverName;
  return out;
}

/** One forward of one request, shared by every caller waiting on it. */
interface ForwardAttempt {
  work: Promise<UpstreamLink | null>;
  /** "sink": sink.forward failed. "record": the sink took it, but the link was not stored. */
  failed?: "sink" | "record";
  /** True when a scheduled try left the request alone because a sink refused it lately. */
  skipped?: boolean;
}

/** How long forwardPending() leaves a request a sink refused before trying it again. */
const REJECTED_RETRY_MS = 24 * 60 * 60 * 1000;
/** Refusals in a row from one sink after which forwardPending() leaves it for the run. */
const REFUSALS_BEFORE_PAUSE = 3;

/**
 * The time the maintainers say they shipped, when it can be believed: a valid time no
 * later than now. One from before the request was forwarded (for example the outcome of
 * an older request it duplicates) is moved up to the forward, so the stage never comes
 * before the request was triaged here. Anything else is dropped, and the stage is dated
 * when the relay saw the answer.
 */
function upstreamTime(at: string | undefined, forwardedAt: string, now: Date): string | undefined {
  if (typeof at !== "string" || at.length > 40) return undefined;
  // An ISO 8601 date and time whose day exists: Date.parse rolls February 30 into March.
  // A time zone is required: without one, Date.parse reads the time in the host's own zone.
  const m = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.exec(at);
  if (!m) return undefined;
  const day = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (day.getUTCMonth() !== Number(m[2]) - 1 || day.getUTCDate() !== Number(m[3])) return undefined;
  const ms = Date.parse(at);
  if (Number.isNaN(ms) || ms > now.getTime()) return undefined;
  const floor = Date.parse(forwardedAt);
  const raised = Number.isNaN(floor) ? ms : Math.max(ms, floor);
  // The floor comes from this server's own clock, which may run ahead: never past now.
  return new Date(Math.min(raised, now.getTime())).toISOString();
}

export class UpstreamRelay {
  private readonly service: ChangeRequestService;
  private readonly sinks: Map<string, UpstreamSink>;
  private readonly extensionId: string | undefined;
  private readonly serverName: string | undefined;
  private readonly onError: (error: unknown, requestId: string) => void;
  private readonly now: () => Date;
  private readonly inFlight = new Map<string, ForwardAttempt>();
  /** This worker's name on the claims it takes in the store. */
  private readonly claimId = randomUUID();
  private readonly claimMs: number;
  private readonly maxPerDay: number;
  private readonly implemented: Map<string, string | false>;
  private readonly onRevisions: ((notice: RevisionNotice) => void | Promise<void>) | undefined;
  private readonly revisionEveryMs: number;
  private readonly revisionState: RevisionState;
  private warnedNoRevisions = false;
  private warnedNoPrimary = false;
  private readonly warnedUnclassified = new Set<string>();
  private sentAt: number[] = [];
  /**
   * Requests a sink refused, with when. forwardPending() leaves them for a day. The record
   * holds the same (relayRefused), for processes started later; this copy covers a refusal
   * the store could not record.
   */
  private readonly rejected = new Map<string, number>();

  /** onError, which must not stop the run if it throws. */
  private report(error: unknown, requestId: string): void {
    try {
      this.onError(error, requestId);
    } catch {
      // The operator's reporter failed. The run goes on.
    }
  }

  /**
   * When a sink last refused the request under this extension, in milliseconds, or
   * undefined: the later of what the record says and what this process saw. A refusal on
   * the record under another identifier came from another registration, and a time more
   * than a day ahead of this clock is not believed, so neither is waited for.
   */
  private refusedAt(record: ChangeRequestRecord, extension: string, nowMs: number): number | undefined {
    const seen = this.rejected.get(record.requestId);
    const refused = record.relayRefused;
    const at = refused && refused.extension === extension ? Date.parse(refused.at) : Number.NaN;
    if (Number.isNaN(at) || at - nowMs >= REJECTED_RETRY_MS) return seen;
    return seen === undefined ? at : Math.max(seen, at);
  }

  /**
   * True when a sink refused the request less than a day ago, and nothing was tried since. A
   * claim newer than the refusal is a later forward whose outcome is not known yet (a refusal
   * gives its claim up), so the next run must look into that one.
   */
  private recentlyRefused(record: ChangeRequestRecord, extension: string, nowMs: number): boolean {
    const at = this.refusedAt(record, extension, nowMs);
    if (at === undefined || nowMs - at >= REJECTED_RETRY_MS) return false;
    return !(record.relayClaim && Date.parse(record.relayClaim.at) > at);
  }

  constructor(options: UpstreamRelayOptions) {
    this.service = options.service;
    // A Map, so a requester's target.name such as "constructor" or "__proto__" never
    // finds a built-in of Object as if it were a sink.
    this.sinks = new Map(Object.entries(options.sinks));
    this.extensionId = options.extensionId;
    // A blank name is no name, and every sink gets the cleaned-up one.
    this.serverName = relayLabel(options.serverName);
    this.onError = options.onError ?? (() => {});
    this.now = options.now ?? (() => new Date());
    this.maxPerDay = options.maxPerDay ?? 20;
    const minutes = options.claimMinutes;
    this.claimMs = (typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0 ? minutes : 10) * 60_000;
    this.implemented = new Map(Object.entries(options.implemented ?? {}));
    this.onRevisions = options.onRevisions;
    this.revisionEveryMs = (options.revisionCheckEveryHours ?? 168) * 3_600_000;
    const remembered = new Map<string, RevisionCheck>();
    this.revisionState = options.revisionState ?? {
      get: (extension) => remembered.get(extension),
      set: (extension, check) => void remembered.set(extension, check),
    };
  }

  /**
   * Forwards each new matching request as it is submitted. Returns a function that
   * stops. Forwarding runs after submit has answered, so a slow or failing sink never
   * delays or fails the requester.
   */
  attach(): () => void {
    return this.service.subscribe((event: ChangeEvent) => {
      if (event.type !== "submitted") return;
      void this.forward(event.requestId).catch((error) => {
        if (error instanceof UpstreamRejectedError) this.rejected.set(event.requestId, this.now().getTime());
        this.report(error, event.requestId);
      });
    });
  }

  /**
   * Forwards one request if it matches and was not forwarded yet. Returns the link,
   * or null when the request does not match. Safe to call again: it forwards once.
   */
  async forward(requestId: string): Promise<UpstreamLink | null> {
    for (;;) {
      const attempt = this.attempt(requestId, false);
      const link = await attempt.work;
      // A scheduled try under way that skips a refused request does not answer this call.
      if (!attempt.skipped) return link;
    }
  }

  /**
   * The forward of requestId under way, or a new one. Every caller waiting on it shares the
   * attempt, and with it where the attempt failed. A scheduled one leaves a request alone
   * that a sink refused less than a day ago.
   */
  private attempt(requestId: string, scheduled: boolean): ForwardAttempt {
    const pending = this.inFlight.get(requestId);
    if (pending) return pending;
    const attempt = {} as ForwardAttempt;
    attempt.work = this.forwardOnce(requestId, attempt, scheduled).finally(() => this.inFlight.delete(requestId));
    this.inFlight.set(requestId, attempt);
    return attempt;
  }

  /**
   * Reads the maintainers' answer for every relayed request that is still open, and
   * moves the request to shipped or declined to match. Run it on a schedule. The
   * requester sees the change as an ordinary inbox update. The same pass asks each
   * sink that publishes revisions whether the extension has moved past the revision
   * this server implements, and reports what it finds.
   */
  async sync(): Promise<SyncReport> {
    const report: SyncReport = { checked: 0, shipped: [], declined: [], revisions: [] };
    let cursor: string | undefined;
    const open: ChangeRequestRecord[] = [];
    do {
      const page = await this.service.listAll({ order: "created", ...(cursor ? { cursor } : {}) });
      for (const r of page.items) {
        if (r.upstream && !isTerminal(r.status)) open.push(r);
        if (r.upstream && r.upstream.scored === undefined) await this.classifyLink(r);
      }
      cursor = page.nextCursor;
    } while (cursor);

    for (const record of open) {
      const link = record.upstream as UpstreamLink;
      const sink = this.sinks.get(link.extension);
      if (!sink) continue;
      report.checked += 1;
      try {
        const state = await sink.poll(link.ref);
        if (state.state === "shipped") {
          const resolution: { availability: "all"; changelogUri?: string } = { availability: "all" };
          const uri = state.url ?? link.url;
          if (uri) resolution.changelogUri = uri;
          const input: Parameters<ChangeRequestService["transition"]>[1] = {
            status: "shipped",
            message: "The extension's maintainers shipped this change.",
            resolution,
          };
          const at = upstreamTime(state.at, link.forwardedAt ?? record.createdAt, this.now());
          if (at) input.at = at;
          await this.service.transition(record.requestId, input);
          report.shipped.push(record.requestId);
        } else if (state.state === "declined") {
          await this.service.transition(record.requestId, {
            status: "declined",
            message: `The extension's maintainers declined this: ${state.reason}`.slice(0, 1000),
          });
          report.declined.push(record.requestId);
        }
      } catch (error) {
        this.report(error, record.requestId);
      }
    }
    report.revisions = await this.checkRevisions();
    return report;
  }

  /**
   * Fills in scored on a stored link that lacks it (written before 0.16.0, or by a sink that
   * did not declare scored before 0.24.0), from the sink registered for its extension, so
   * the scorecard can count it (SEP section 13). This assumes that sink is the one that took
   * the request; an operator who swapped it sets scored with service.setUpstream instead.
   * A link whose extension has no sink, or whose sink does not declare scored, stays
   * unknown, the scorecard leaves relayed counts out, and onError says so once.
   */
  private async classifyLink(record: ChangeRequestRecord): Promise<void> {
    const link = record.upstream as UpstreamLink;
    const sink = this.sinks.get(link.extension);
    if (!sink || typeof sink.scored !== "boolean") {
      this.warnUnclassified(link.extension, sink === undefined, record.requestId);
      return;
    }
    try {
      if (await this.service.classifyUpstream(record.requestId, link, sink.scored)) {
        record.upstream = { ...link, scored: sink.scored };
      }
    } catch (error) {
      this.report(error, record.requestId);
    }
  }

  private warnUnclassified(extension: string, noSink: boolean, requestId: string): void {
    if (this.warnedUnclassified.has(extension)) return;
    this.warnedUnclassified.add(extension);
    const why = noSink ? `no sink is registered under ${extension}` : `the sink under ${extension} does not declare scored`;
    try {
      this.onError(
        new Error(`Request ${requestId} was relayed, but ${why}, so it cannot be told whether the place keeps a scorecard; the scorecard leaves its relayed counts out until it can. Set scored on the sink, or set the link's scored with setUpstream.`),
        `scored:${extension}`,
      );
    } catch {
      // An onError that throws does not stop sync.
    }
  }

  /**
   * Tells the maintainers whether the change they shipped for a relayed request worked
   * (SEP sections 3 and 11). Call it after this server's operator has checked the fix
   * itself, for example by upgrading and re-running its own tests. It is this server's
   * own result: do not pass along what a requester reported. Returns false when the
   * request was not relayed or its sink cannot carry a confirmation.
   */
  async confirmUpstream(requestId: string, confirmation: UpstreamConfirmation): Promise<boolean> {
    const record = await this.service.recordOf(requestId).catch(() => undefined);
    const link = record?.upstream;
    if (!link) return false;
    const sink = this.sinks.get(link.extension);
    if (!sink?.confirm) return false;
    const sent: UpstreamConfirmation = { outcome: confirmation.outcome };
    if (confirmation.evidence !== undefined) sent.evidence = confirmation.evidence;
    if (confirmation.testedVersion !== undefined) sent.testedVersion = confirmation.testedVersion.slice(0, 100);
    if (confirmation.note !== undefined) sent.note = confirmation.note.slice(0, 1000);
    await sink.confirm(link.ref, sent);
    return true;
  }

  /**
   * Looks for revisions newer than the one this server implements (SEP section 1).
   * sync() runs it; call it alone to check without syncing. An answer sync() just read
   * names the maintainers' revision, so the feed is read only when that revision is
   * ahead and the operator has not been told, or when revisionCheckEveryHours have
   * passed. force reads the feed now. The call sends the revision string, paging
   * parameters, and nothing about a requester.
   */
  async checkRevisions(options: { force?: boolean } = {}): Promise<RevisionNotice[]> {
    const notices: RevisionNotice[] = [];
    for (const [extension, sink] of this.sinks) {
      const set = this.implemented.get(extension);
      const implemented = set ?? (extension === this.extensionId ? SPEC_VERSION : undefined);
      if (!implemented) continue;
      if (!sink.revisionsSince) {
        // Said once: a hand-written wrapper around a sink drops the check without a sign.
        if (!this.warnedNoRevisions && (set !== undefined || extension === this.extensionId)) {
          this.warnedNoRevisions = true;
          this.report(
            new Error(`The sink for ${extension} cannot list revisions, so new revisions are not checked. Wrap a sink with wrapSink to keep the check, or set implemented to false.`),
            `revisions:${extension}`,
          );
        }
        continue;
      }
      try {
        const now = this.now();
        let seen: string | undefined;
        let seenAt: number | undefined = now.getTime();
        if (sink.takeRevisionSeen) {
          const taken = sink.takeRevisionSeen();
          seen = taken?.revision;
          // Without a time it can be believed, an answer cannot stand in for the feed.
          const at = taken ? Date.parse(taken.at) : Number.NaN;
          seenAt = Number.isNaN(at) ? undefined : Math.min(at, now.getTime());
        } else {
          seen = sink.takeRevision?.();
        }
        const state = await this.revisionState.get(extension);
        const due = options.force === true || !state || now.getTime() - Date.parse(state.at) >= this.revisionEveryMs;
        const ahead = seen !== undefined && compareVersions(seen, implemented) > 0;
        if (!due && !(ahead && seen !== state?.latest)) continue;
        // An answer that says the maintainers have not moved is as good as the feed, from when
        // it was read, unless the caller asked for the feed itself. One read a full interval ago
        // or more says nothing about now.
        if (seen !== undefined && !ahead && options.force !== true && seenAt !== undefined && now.getTime() - seenAt < this.revisionEveryMs) {
          await this.revisionState.set(extension, { at: new Date(seenAt).toISOString() });
          continue;
        }
        const revisions = await sink.revisionsSince(implemented);
        const latest = revisions[0];
        const check: RevisionCheck = { at: now.toISOString() };
        // Only a revision the read returned is recorded as told. A newer revision an answer
        // named but the feed does not show yet (it is still being published) is read again
        // at the next sync, since it still differs from the one recorded.
        if (latest) check.latest = latest.version;
        if (!latest && ahead) continue;
        if (!latest) {
          await this.revisionState.set(extension, check);
          continue;
        }
        const notice: RevisionNotice = {
          extension,
          implemented,
          latest: latest.version,
          breaking: revisions.filter((r) => r.breaking).length,
          revisions,
        };
        notices.push(notice);
        // The check counts as made only once the operator has been told. If the notice
        // fails, for example because the operator's channel is down, the check is left due,
        // so the next sync tries again instead of waiting out the week.
        try {
          if (this.onRevisions) await this.onRevisions(notice);
        } catch (error) {
          await this.revisionState.set(extension, { at: new Date(0).toISOString() });
          throw error;
        }
        await this.revisionState.set(extension, check);
      } catch (error) {
        this.report(error, `revisions:${extension}`);
      }
    }
    return notices;
  }

  /**
   * Forwards every open request that should have been relayed and was not, for example
   * because the sink was down or a cap was reached. Run it with sync(). The daily cap stops
   * the run. A sink that fails for any other reason is left alone for the rest of the run
   * while other sinks go on, except when it throws UpstreamRejectedError: that request is
   * reported through onError, left for a day, and the next one is tried, so one request the
   * place refuses never holds back the others. The refusal is kept on the stored request, so
   * the day holds in a process started since. Once it is over, one such request per sink is
   * tried first and the others after those no sink has refused. A failure to record a forward that reached
   * the sink stops the run, so a store that cannot write never files the same requests
   * over and over.
   */
  async forwardPending(): Promise<string[]> {
    this.warnIfNoPrimarySink();
    const fresh: ChangeRequestRecord[] = [];
    const refusedBefore: { record: ChangeRequestRecord; at: number }[] = [];
    const nowMs = this.now().getTime();
    const waiting = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.service.listAll({ order: "created", ...(cursor ? { cursor } : {}) });
      for (const r of page.items) {
        const extension = this.extensionFor(r);
        if (
          !r.upstream && !isTerminal(r.status) && extension !== undefined && this.sinks.has(extension)
        ) {
          waiting.add(r.requestId);
          const at = this.refusedAt(r, extension, nowMs);
          if (at === undefined) fresh.push(r);
          else if (!this.recentlyRefused(r, extension, nowMs)) refusedBefore.push({ record: r, at });
        }
      }
      cursor = page.nextCursor;
    } while (cursor);
    // Drops old refusals of requests that ended, so the map does not keep them for good. One
    // still waiting stays, because its refusal decides its place in line.
    for (const [id, at] of this.rejected) if (nowMs - at >= REJECTED_RETRY_MS && !waiting.has(id)) this.rejected.delete(id);
    const forwarded: string[] = [];
    // Sinks that failed in this run. Keyed by the sink itself, since one sink can serve
    // several identifiers.
    const down = new Set<UpstreamSink>();
    // Refusals in a row per sink. Several in a row look like the sink refusing everything,
    // for example after the place changed its rules, so the sink is left for this run.
    const refusals = new Map<UpstreamSink, number>();
    // Oldest first: the scan is in creation order. Requests refused before come last, the
    // longest wait first: on a daily schedule they are due again on every run, and tried first
    // they would pause the sink before it saw a request it has never refused. One per
    // sink does go first, so a steady stream of new refusals cannot keep the older ones
    // waiting for good; a single refusal never pauses the sink.
    refusedBefore.sort((a, b) => a.at - b.at);
    const first: ChangeRequestRecord[] = [];
    const last: ChangeRequestRecord[] = [];
    const sinksTried = new Set<UpstreamSink | undefined>();
    for (const { record } of refusedBefore) {
      const sink = this.sinks.get(this.extensionFor(record) as string);
      (sinksTried.has(sink) ? last : first).push(record);
      sinksTried.add(sink);
    }
    for (const record of [...first, ...fresh, ...last]) {
      const extension = this.extensionFor(record);
      const sink = extension === undefined ? undefined : this.sinks.get(extension);
      if (sink && down.has(sink)) continue;
      // A refusal attach() saw while this run was busy counts too.
      if (extension !== undefined && this.recentlyRefused(record, extension, this.now().getTime())) continue;
      const attempt = this.attempt(record.requestId, true);
      try {
        if (await attempt.work) forwarded.push(record.requestId);
        if (sink && !attempt.skipped) refusals.delete(sink);
      } catch (error) {
        const fromSink = attempt.failed === "sink";
        const unrecorded = attempt.failed === "record";
        if (error instanceof UpstreamRejectedError) {
          this.rejected.set(record.requestId, this.now().getTime());
          const inARow = (sink ? refusals.get(sink) ?? 0 : 0) + 1;
          if (sink) refusals.set(sink, inARow);
          if (sink && inARow >= REFUSALS_BEFORE_PAUSE) down.add(sink);
        } else if (fromSink && sink) {
          // Only a failure of the sink itself means the place is down. A local read or write
          // that failed says nothing about the sink's other requests.
          down.add(sink);
        }
        this.report(error, record.requestId);
        if (error instanceof RelayCapError || unrecorded) break;
      }
    }
    return forwarded;
  }

  private async forwardOnce(requestId: string, attempt: ForwardAttempt, scheduled: boolean): Promise<UpstreamLink | null> {
    const record = await this.service.recordOf(requestId);
    if (record.upstream) return record.upstream;
    const extension = this.extensionFor(record);
    const sink = extension === undefined ? undefined : this.sinks.get(extension);
    if (extension !== undefined && extension === this.extensionId && !sink) this.warnIfNoPrimarySink();
    if (isTerminal(record.status) || extension === undefined || !sink) return null;
    // The name goes only to a maintainers' endpoint, which must keep it to the maintainers
    // (SEP section 3). Any other sink may publish what it is given.
    const copy = upstreamRequest(record, sink.scored === true ? this.serverName : undefined);
    // A first look at the cap, so a full day writes no relay key for every new request.
    this.checkCap(this.now().getTime());
    // Taken in the store, so another worker sharing it (a second process, a serverless
    // instance) does not send the same request while this one does.
    // A scheduled try checks the refusal in the same guarded write: another worker's run may
    // have had this request refused since this run read it.
    const guard = scheduled
      ? { unless: (latest: ChangeRequestRecord) => this.recentlyRefused(latest, extension, this.now().getTime()) }
      : {};
    const claim = await this.service.claimRelay(requestId, this.claimId, this.claimMs, guard);
    if (claim.outcome === "linked") return claim.link;
    if (claim.outcome === "skipped") {
      attempt.skipped = true;
      return null;
    }
    if (claim.outcome === "held") return null;
    copy.key = claim.key;
    // Nothing was sent by this try: the claim is given up, keeping the trace of an earlier
    // try whose outcome is unknown. A failure to give it up only delays the next try.
    const release = async (refused?: { extension: string; at: string }) => {
      try {
        await this.service.releaseRelay(requestId, this.claimId, { unknown: claim.retry, ...(refused ? { refused } : {}) });
      } catch (error) {
        this.report(error, requestId);
      }
    };
    let sent: { ref: string; url?: string } | undefined;
    // An earlier forward left its claim: the place may have taken the request before the
    // answer or the link was lost. A sink that can look says whether it did.
    if (claim.retry && sink.find) {
      try {
        sent = (await sink.find(copy)) ?? undefined;
      } catch (error) {
        // Not marked as the sink being down: a lookup that cannot tell for this one
        // request says nothing about the requests after it.
        await release(error instanceof UpstreamRejectedError ? { extension, at: this.now().toISOString() } : undefined);
        throw error;
      }
      if (!sent) {
        // The lookup may have used up most of the claim. It is taken afresh, in one guarded
        // write, so the send below starts with a whole claim, and stops here if another
        // worker took the request over or filed it while the lookup ran.
        const renewed = await this.service.claimRelay(requestId, this.claimId, this.claimMs, guard);
        if (renewed.outcome === "linked") return renewed.link;
        if (renewed.outcome !== "claimed") {
          if (renewed.outcome === "skipped") attempt.skipped = true;
          return null;
        }
      }
    }
    if (!sent) {
      // Read again just before sending: the lookup above can take long, and the request
      // may have been withdrawn, linked by another worker, or claimed after this claim ran out.
      const latest = await this.service.recordOf(requestId);
      if (latest.upstream) return latest.upstream;
      if (isTerminal(latest.status)) {
        await release();
        return null;
      }
      if (latest.relayClaim?.id !== this.claimId) return null;
      // The cap is checked and the slot taken together, with no await between, so forwards of
      // different requests running at once cannot all pass the check. A local failure before
      // this point costs no slot.
      const nowMs = this.now().getTime();
      try {
        this.checkCap(nowMs);
      } catch (error) {
        await release();
        throw error;
      }
      this.sentAt.push(nowMs);
      try {
        sent = await sink.forward(copy);
      } catch (error) {
        // A request the place refused was not filed, so it does not count against the cap.
        // Any other failure keeps its slot and its claim: the place may have filed it and
        // lost the answer, so other workers wait out the claim, and the next try asks the
        // sink (find) before it files again.
        if (error instanceof UpstreamRejectedError) {
          const slot = this.sentAt.lastIndexOf(nowMs);
          if (slot >= 0) this.sentAt.splice(slot, 1);
          await release({ extension, at: this.now().toISOString() });
        } else {
          attempt.failed = "sink";
        }
        throw error;
      }
    }
    // A sink that does not say whether its place keeps a scorecard leaves the link unknown
    // rather than guess (see scored); sync() reports it.
    const link: UpstreamLink = { extension, ref: sent.ref, forwardedAt: this.now().toISOString() };
    if (typeof sink.scored === "boolean") link.scored = sink.scored;
    if (sent.url) link.url = sent.url;
    let kept: UpstreamLink;
    try {
      kept = await this.service.linkRelay(requestId, link);
    } catch (error) {
      attempt.failed = "record";
      throw error;
    }
    if (kept.ref !== link.ref || kept.extension !== link.extension) {
      // This forward outlived its claim and another worker filed the request meanwhile.
      // The link already recorded is the one followed; the operator hears of the extra copy.
      // No reference in the text: a maintainers' endpoint's holds its ticket, a credential.
      this.report(new Error(`${requestId} was filed twice: a forward answered after its claim ran out, and another worker had filed it meanwhile. The link on record is kept. Set claimMinutes above the sink's slowest answer.`), requestId);
      return kept;
    }

    // Tell the requester where it went. Only a received request moves; if a builder
    // already triaged it, the link is still on the record for the builder side.
    if (record.status === "received") {
      const where = link.url ? `: ${link.url}` : ".";
      try {
        await this.service.transition(requestId, {
          status: "triaged",
          message: `Relayed to the extension's maintainers${where}`.slice(0, 1000),
        });
      } catch (error) {
        // Someone moved it in the meantime, or the write failed. The link is recorded either
        // way, so the forward counts; only an unexpected failure is reported.
        if (!(error instanceof ChangeRequestError)) this.report(error, requestId);
      }
    }
    return link;
  }

  /**
   * Said once: extensionId has no sink, but a sink is registered for the change requests
   * extension under another identifier. That sink only follows links recorded under it,
   * so new requests about the extension are not relayed (as before 0.22.0 they were, when
   * they named that identifier).
   */
  /** Throws RelayCapError when maxPerDay forwards were made in the last 24 hours. */
  private checkCap(nowMs: number): void {
    this.sentAt = this.sentAt.filter((t) => nowMs - t < 24 * 60 * 60 * 1000);
    if (this.maxPerDay > 0 && this.sentAt.length >= this.maxPerDay) {
      throw new RelayCapError(`The relay forwards at most ${this.maxPerDay} requests a day.`);
    }
  }

  private warnIfNoPrimarySink(): void {
    if (this.warnedNoPrimary || this.extensionId === undefined || this.sinks.has(this.extensionId)) return;
    const other = [...this.sinks.keys()].find((key) => isChangeRequestsName(key));
    if (other === undefined) return;
    this.warnedNoPrimary = true;
    try {
      this.onError(
        new Error(`No sink is registered under extensionId ${this.extensionId}, so new requests about the extension are not relayed. The sink under ${other} only follows requests already forwarded under it: register it under ${this.extensionId} too.`),
        `sinks:${this.extensionId}`,
      );
    } catch {
      // A warning must never stop relay work.
    }
  }

  /** The extension a request is about, if any. */
  private extensionFor(record: ChangeRequestRecord): string | undefined {
    const named = record.target?.type === "extension" ? record.target.name : undefined;
    const ours = named === undefined || isChangeRequestsName(named);
    if (!ours) return named;
    // The change requests extension, under whatever identifier the request names (SEP
    // section 1). A request marked "app" is about this server's own implementation and
    // stays here. Anything else about it goes out under extensionId, so every link is
    // recorded under one key and dropping an old identifier strands nothing. Servers that
    // implemented the extension before it had one identifier advertise their own vendor
    // prefix, which is why other prefixes land here too.
    // With extensionId set, the name a request uses never picks the sink: a sink kept under
    // an old identifier only follows the links already recorded under it (sync).
    if (record.about !== "spec") return undefined;
    if (this.extensionId !== undefined) return this.extensionId;
    return named;
  }
}

// ---- Change requests endpoint sink ---------------------------------------

/**
 * Sends one MCP request to the maintainers' endpoint and returns its result.
 * endpointCaller in "./endpoint" builds one from a URL.
 */
export type UpstreamCall = (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;

export interface ChangeRequestsEndpointSinkOptions {
  /** Reaches the endpoint the extension's maintainers named for relayed requests. */
  call: UpstreamCall;
  /** The clock used to date the revisions the endpoint names on its answers. */
  now?: () => Date;
}

/** Error reasons from the endpoint that mean it refused this request, not every request. */
const REJECTED_REASONS = new Set(["invalid_params", "kind_unsupported", "tests_unsupported"]);

/** A JSON-RPC error from the endpoint whose reason is invalid_params. */
function isInvalidParams(error: unknown): boolean {
  const e = error as { code?: unknown; data?: { reason?: unknown } } | null;
  return e?.code === -32602 && e.data?.reason === "invalid_params";
}

/** True when an error from an UpstreamCall is the endpoint refusing this one request (SEP section 10). */
function isRequestRejection(error: unknown): boolean {
  const e = error as { code?: unknown; data?: { reason?: unknown } } | null;
  return e?.code === -32602 && typeof e.data?.reason === "string" && REJECTED_REASONS.has(e.data.reason);
}

/**
 * A key for a relayed copy made from the request itself, for a sink used without
 * UpstreamRelay. The same request always gets the same key, and it names no server.
 *
 * Anyone who knows the request can work this key out, the original requester included, and
 * on an endpoint that takes anonymous callers the key and the request together return the
 * ticket. UpstreamRelay therefore sends a random key it keeps with the request
 * (UpstreamRequest.key), and ChangeRequestsEndpointSink uses that one when it is there.
 */
export function relayKey(request: UpstreamRequest): string {
  const parts = [
    request.requestId, request.submittedAt, request.kind, request.title, request.description,
    request.target ?? null, request.failureMode ?? null, request.impact ?? null,
  ];
  return `relay:${createHash("sha256").update(stableJson(parts)).digest("hex")}`;
}

/**
 * The operator's name for this server as it is sent: one line of well-formed text, trimmed,
 * and cut on a whole character. A line break or control character becomes a space and half
 * of a surrogate pair is dropped, so a name the receiver would refuse never blocks a forward.
 */
export function relayLabel(name: string | undefined): string | undefined {
  const clean = (name ?? "")
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\s]+/g, " ")
    .trim();
  let label = "";
  for (const ch of clean) {
    if (label.length + ch.length > LIMITS.relayedBy) break;
    label += ch;
  }
  return label.trim() || undefined;
}

/**
 * Relays to an endpoint that itself speaks this extension and accepts anonymous
 * callers (SEP section 3). The relaying server needs no account or credential there:
 * it submits anonymously, keeps the ticket, and reads the answer with it.
 */
export class ChangeRequestsEndpointSink implements UpstreamSink {
  readonly scored = true;
  private readonly send: UpstreamCall;
  private readonly now: () => Date;
  private seenRevision: { revision: string; at: number } | undefined;

  constructor(options: ChangeRequestsEndpointSinkOptions) {
    if (typeof options?.call !== "function") throw new Error("ChangeRequestsEndpointSink needs a call function.");
    this.send = options.call;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Sends one request and keeps the revision the endpoint names on its answer (SEP section
   * 1). The feed read itself passes remember false: its answer is not a separate sign.
   */
  private async call(method: string, params: Record<string, unknown>, remember = true): Promise<Record<string, unknown>> {
    const result = await this.send(method, params);
    if (!remember) return result;
    const meta = result._meta;
    if (meta && typeof meta === "object") {
      for (const [key, value] of Object.entries(meta as Record<string, unknown>)) {
        // Only the change requests extension's revision: another extension's says nothing here.
        if (!isChangeRequestsName(key)) continue;
        const revision = (value as { specVersion?: unknown } | null)?.specVersion;
        // The newest one read since the last take, so a sign that the maintainers moved
        // ahead is kept until the relay sees it.
        if (typeof revision === "string" && revision.length <= 100) {
          if (!this.seenRevision || compareVersions(revision, this.seenRevision.revision) >= 0) {
            this.seenRevision = { revision, at: this.now().getTime() };
          }
        }
      }
    }
    return result;
  }

  takeRevision(): string | undefined {
    return this.takeRevisionSeen()?.revision;
  }

  takeRevisionSeen(): { revision: string; at: string } | undefined {
    const seen = this.seenRevision;
    this.seenRevision = undefined;
    return seen && { revision: seen.revision, at: new Date(seen.at).toISOString() };
  }

  async forward(request: UpstreamRequest): Promise<{ ref: string; url?: string }> {
    const params: Record<string, unknown> = {
      kind: request.kind,
      title: request.title,
      description: request.description,
      idempotencyKey: request.key ?? relayKey(request),
    };
    const label = relayLabel(request.server);
    if (label) params.relayedBy = label;
    if (request.target) params.target = request.target;
    if (request.failureMode !== undefined) params.failureMode = request.failureMode;
    if (request.impact) params.impact = request.impact;
    let result: Record<string, unknown>;
    try {
      result = await this.call("changeRequests/submit", params);
    } catch (error) {
      if (isRequestRejection(error)) {
        throw new UpstreamRejectedError(`The endpoint refused this request: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500), { cause: error });
      }
      throw error;
    }
    const { requestId, ticket } = result;
    if (typeof requestId !== "string" || typeof ticket !== "string" || /\s/.test(requestId)) {
      throw new Error("The endpoint returned no ticket. It must accept anonymous callers.");
    }
    // The ticket is a credential. The ref stays on the stored record, which callers never see.
    return { ref: `${requestId} ${ticket}` };
  }

  async poll(ref: string): Promise<UpstreamState> {
    const space = ref.indexOf(" ");
    if (space <= 0) throw new Error("Not an endpoint ref.");
    const status = await this.call("changeRequests/get", { requestId: ref.slice(0, space), ticket: ref.slice(space + 1) });
    const message = typeof status.message === "string" ? status.message : undefined;
    switch (status.status) {
      case "shipped": {
        const shipped: UpstreamState = { state: "shipped" };
        const uri = (status.resolution as { changelogUri?: unknown } | undefined)?.changelogUri;
        if (typeof uri === "string") shipped.url = uri;
        // When the change went live there, so the stage here is not dated by when sync ran.
        // UpstreamRelay.sync() checks the time before using it.
        const live = (status.stages as { live?: unknown } | undefined)?.live;
        if (typeof live === "string") shipped.at = live;
        return shipped;
      }
      case "declined":
        return { state: "declined", reason: message ?? "no reason given" };
      case "duplicate": {
        // The maintainers merged it into a request they already had. Its outcome is that
        // request's outcome, so follow it rather than telling the requester no (SEP section 3).
        const original = status.original as { status?: unknown; updatedAt?: unknown; resolution?: { changelogUri?: unknown } } | undefined;
        if (original?.status === "shipped") {
          const shipped: UpstreamState = { state: "shipped" };
          const uri = original.resolution?.changelogUri;
          if (typeof uri === "string") shipped.url = uri;
          // original carries no stages. Its updatedAt is when it last changed, which is at or
          // after its ship time and never later than this poll, so it is the closest time.
          if (typeof original.updatedAt === "string") shipped.at = original.updatedAt;
          return shipped;
        }
        if (original?.status === "declined") {
          return { state: "declined", reason: "it duplicates a request the maintainers declined" };
        }
        if (original?.status === "withdrawn") {
          return { state: "declined", reason: "it duplicates a request that was withdrawn" };
        }
        return { state: "open" };
      }
      case "withdrawn":
        return { state: "declined", reason: "it was withdrawn" };
      default:
        return { state: "open" };
    }
  }

  /** Confirms with the ticket, which names that one request and nobody behind it. */
  async confirm(ref: string, confirmation: UpstreamConfirmation): Promise<void> {
    const space = ref.indexOf(" ");
    if (space <= 0) throw new Error("Not an endpoint ref.");
    await this.call("changeRequests/confirm", { requestId: ref.slice(0, space), ticket: ref.slice(space + 1), ...confirmation });
  }

  /** Reads the endpoint's changes feed (SEP section 12) from sinceVersion on. */
  async revisionsSince(sinceVersion: string): Promise<UpstreamRevision[]> {
    let out: UpstreamRevision[] = [];
    let before: UpstreamRevision[] = [];
    let cursor: string | undefined;
    let restarted = false;
    // A bound on pages, so a feed that never ends its cursor cannot hold sync() open. A
    // restart gets the bound afresh.
    const maxPages = 20;
    for (let page = 0; page < maxPages; page += 1) {
      let result: Record<string, unknown>;
      try {
        result = await this.call("changeRequests/changes", { sinceVersion, limit: 50, ...(cursor ? { cursor } : {}) }, false);
      } catch (error) {
        // An endpoint refuses a cursor (invalid_params) once its feed has changed under the
        // run, for one because its instances disagree for a few seconds: read again from
        // the first page, once, so the answer comes from one view of the feed. Any other
        // error fails the read as before.
        if (!cursor || restarted || !isInvalidParams(error)) throw error;
        restarted = true;
        before = out;
        out = [];
        cursor = undefined;
        page = -1;
        continue;
      }
      for (const entry of Array.isArray(result.changes) ? result.changes : []) {
        const e = entry as Record<string, unknown>;
        if (typeof e.version !== "string" || typeof e.summary !== "string") continue;
        const revision: UpstreamRevision = {
          version: e.version.slice(0, 100),
          type: typeof e.type === "string" ? e.type.slice(0, 40) : "changed",
          breaking: e.breaking === true,
          // The text is the maintainers', and untrusted here: it is cut to a line.
          summary: e.summary.replace(/\s+/g, " ").slice(0, 500),
        };
        if (typeof e.publishedAt === "string") revision.publishedAt = e.publishedAt.slice(0, 40);
        if (typeof e.changelogUri === "string" && /^https:\/\//.test(e.changelogUri)) revision.changelogUri = e.changelogUri.slice(0, 500);
        out.push(revision);
      }
      cursor = typeof result.nextCursor === "string" ? result.nextCursor : undefined;
      if (!cursor) break;
    }
    // The first read saw a revision the second did not reach: the endpoint is between two
    // revisions. Neither read can be trusted to hold all of the newer one, so the check
    // fails and stays due, and the next sync reads the feed again.
    const newest = (list: UpstreamRevision[]) =>
      list.reduce<string | undefined>((m, r) => (m === undefined || compareVersions(r.version, m) > 0 ? r.version : m), undefined);
    const was = newest(before);
    const now = newest(out);
    if (restarted && was !== undefined && (now === undefined || compareVersions(was, now) > 0)) {
      throw new Error(`The endpoint's changes feed moved between revisions during the read (${was} first, then ${now ?? "none"}). It is read again at the next sync.`);
    }
    return out;
  }
}

// ---- GitHub Issues sink --------------------------------------------------

export interface GitHubIssueSinkOptions {
  /** owner/name: the repository where the extension's maintainers accept requests. */
  repo: string;
  /** A token that can create issues in repo. Supplied by the server operator. */
  token: string;
  /** Labels for new issues. Default ["agent-change-request"]. */
  labels?: string[];
  /**
   * The login of the account the token files issues as. find() looks only at issues that
   * account opened. Left out, it is read once from the host's /user, which an app
   * installation token cannot call: set it for one.
   */
  login?: string;
  /**
   * The base URL of your GitHub host's REST API, such as https://api.github.example, or
   * https://github.example/api/v3 for a GitHub Enterprise Server. Required: the request text and the token go there, so
   * the operator names the host rather than a default choosing it.
   */
  apiBase: string;
  fetch?: typeof fetch;
}

/** Stops agent text from pinging people or teams in the maintainers' tracker. */
function neutralize(text: string): string {
  return text.replace(/@(?=[A-Za-z0-9_-])/g, "@​");
}

function quote(text: string): string {
  return neutralize(text)
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

export function issueBody(request: UpstreamRequest): string {
  const facts: string[] = [`- Kind: \`${request.kind}\``];
  if (request.target) {
    const t = request.target;
    const parts = [t.type, t.name, t.component].filter((p): p is string => typeof p === "string" && p.length > 0);
    facts.push(`- Target: \`${neutralize(parts.join(" / "))}\``);
  }
  if (request.failureMode) facts.push(`- Failure mode: \`${neutralize(request.failureMode)}\``);
  if (request.impact) {
    const i = request.impact;
    const bits = [
      i.blocked !== undefined ? `blocked ${i.blocked}` : null,
      i.frequency ?? null,
      i.severity ? `severity ${i.severity}` : null,
      i.detectability ? `detectability ${i.detectability}` : null,
    ].filter(Boolean);
    if (bits.length) facts.push(`- Impact: ${bits.join(", ")}`);
  }
  // The relaying server's name is left out: an issue may be public, and the name is for
  // the maintainers' own view only (SEP section 3).
  facts.push(`- Request: \`${request.requestId}\`, submitted ${request.submittedAt}`);
  return [
    "An agent filed this change request about the extension itself. The relaying server sent only the fields below: no requester identity, task context, or acceptance tests.",
    "",
    quote(request.description),
    "",
    ...facts,
    "",
    "Close this issue as completed when the change ships, or as not planned to decline it. The relaying server reads that state and tells the requester.",
    // How the relay finds this issue again when its answer was lost (see find).
    ...(request.key ? ["", copyMarker(request.key)] : []),
  ].join("\n");
}

/**
 * A hidden line that marks an issue as the copy of one relayed request. A digest, so the
 * relay key itself, which a maintainers' endpoint treats as a credential, is never published.
 */
function copyMarker(key: string): string {
  return `<!-- relayed-copy: ${createHash("sha256").update(`relayed-copy:${key}`).digest("hex").slice(0, 32)} -->`;
}

interface IssueResponse {
  number: number;
  html_url: string;
  body?: string | null;
  state: "open" | "closed";
  state_reason?: string | null;
  closed_at?: string | null;
  closed_by?: { login?: string } | null;
  user?: { login?: string } | null;
  repository_url?: string;
  /** Present when the issue is a pull request. */
  pull_request?: { merged_at?: string | null } | null;
}

/** The host of a URL, lower case, or undefined. */
function hostOf(url: string | undefined): string | undefined {
  try {
    return url ? new URL(url).host.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/** True when the issue answered is in repo, and not one moved elsewhere and followed there. */
function inRepo(issue: IssueResponse, repo: string): boolean {
  const where = issue.repository_url ?? "";
  if (where) return where.toLowerCase().endsWith(`/repos/${repo.toLowerCase()}`);
  try {
    return new URL(issue.html_url).pathname.toLowerCase().startsWith(`/${repo.toLowerCase()}/`);
  } catch {
    return false;
  }
}

/** True when the close of an issue the relay was pointed at can be believed. */
function trustedClose(issue: IssueResponse, first: IssueResponse): boolean {
  const closer = issue.closed_by?.login?.toLowerCase();
  if (!closer) return false;
  if (closer === first.closed_by?.login?.toLowerCase()) return true;
  return closer !== issue.user?.login?.toLowerCase();
}

interface IssueComment {
  body?: string | null;
  user?: { login?: string } | null;
}

/**
 * Files each relayed request as a GitHub issue and reads its state back. Closed as
 * completed means shipped, and closed as not planned means declined. Closed as a duplicate
 * follows the issue named in a "Duplicate of #N" comment by the person who closed it (who
 * needs triage rights to close an issue the relay opened), so the request gets
 * that issue's outcome, and stays open while that issue is open. With no issue named, a
 * duplicate is declined.
 *
 * Every error is taken to mean GitHub cannot be reached for now: this sink never throws
 * UpstreamRejectedError, because GitHub's refusals (a bad label, a token without access)
 * apply to every request alike.
 */
export class GitHubIssueSink implements UpstreamSink {
  /** An issue tracker keeps no scorecard, so a mirrored request is counted here alone. */
  readonly scored = false;
  private readonly repo: string;
  private readonly token: string;
  private readonly labels: string[];
  private readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;
  private login: string | undefined;

  constructor(options: GitHubIssueSinkOptions) {
    if (!options.token) throw new Error("GitHubIssueSink needs a token.");
    if (options.login !== undefined && !/^[\w.-]+(\[bot\])?$/.test(options.login)) throw new Error("login must be an account name.");
    this.login = options.login;
    this.repo = options.repo;
    if (typeof this.repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(this.repo)) throw new Error("repo must be owner/name.");
    this.token = options.token;
    this.labels = options.labels ?? ["agent-change-request"];
    let base: URL | undefined;
    try {
      base = typeof options.apiBase === "string" ? new URL(options.apiBase) : undefined;
    } catch {
      base = undefined;
    }
    const local = base?.hostname === "localhost" || base?.hostname === "127.0.0.1" || base?.hostname === "[::1]";
    if (!base || !(base.protocol === "https:" || (local && base.protocol === "http:"))) {
      throw new Error("GitHubIssueSink needs apiBase: the https base URL of your GitHub host's REST API.");
    }
    this.apiBase = options.apiBase.replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? fetch;
  }

  async forward(request: UpstreamRequest): Promise<{ ref: string; url?: string }> {
    const issue = await this.call<IssueResponse>("POST", `/repos/${this.repo}/issues`, {
      title: neutralize(request.title).slice(0, 256),
      body: issueBody(request),
      labels: this.labels,
    });
    return { ref: `${this.repo}#${issue.number}`, url: issue.html_url };
  }

  /**
   * The issue an earlier forward of this request opened, found by the hidden marker in its
   * body, or null. Only issues opened by the account this sink files as are read, so
   * nobody else can point the request at an issue of their own by copying the marker into
   * it (the author of an issue can edit its body, and close it). Labels are not used to
   * find it: a host drops them when the token may not set them. Throws when that account
   * has more issues to read than this looks through, so the relay waits rather than file
   * a second one.
   */
  async find(request: UpstreamRequest): Promise<{ ref: string; url?: string } | null> {
    if (!request.key) return null;
    const marker = copyMarker(request.key);
    // Changed since the request was filed here, less a day for clocks that disagree.
    const filed = Date.parse(request.submittedAt);
    const since = Number.isNaN(filed) ? "" : `&since=${encodeURIComponent(new Date(filed - 86_400_000).toISOString())}`;
    const login = await this.account();
    for (let page = 1; page <= 10; page += 1) {
      const issues = await this.call<IssueResponse[]>(
        "GET",
        `/repos/${this.repo}/issues?state=all&creator=${encodeURIComponent(login)}&sort=created&direction=asc&per_page=100&page=${page}${since}`,
      );
      // An answer that is no list says nothing about whether the issue exists.
      if (!Array.isArray(issues)) throw new Error(`GitHub's list of issues in ${this.repo} was not a list.`);
      for (const issue of issues) {
        // The host filtered by creator; checked again here, since the outcome rests on it.
        const mine = issue.user?.login?.toLowerCase() === login.toLowerCase();
        if (mine && !issue.pull_request && typeof issue.body === "string" && issue.body.includes(marker)) {
          return { ref: `${this.repo}#${issue.number}`, url: issue.html_url };
        }
      }
      if (issues.length < 100) return null;
    }
    throw new Error(`Too many issues in ${this.repo} to tell whether this request was already filed there.`);
  }

  /** The account the token files as: the login option, or read once from the host. */
  private async account(): Promise<string> {
    if (this.login) return this.login;
    const user = await this.call<{ login?: unknown }>("GET", "/user");
    if (typeof user?.login !== "string" || !/^[\w.-]+(\[bot\])?$/.test(user.login)) {
      throw new Error("GitHubIssueSink could not read which account its token files as. Set the login option.");
    }
    this.login = user.login;
    return user.login;
  }

  async poll(ref: string): Promise<UpstreamState> {
    const match = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(ref);
    if (!match) throw new Error(`Not a GitHub issue ref: ${ref}`);
    const repo = match[1]!;
    const seen = new Set<string>();
    let number = match[2]!;
    let first: IssueResponse | undefined;
    // A duplicate can point at another duplicate. A few hops at most, and never a loop.
    for (let hop = 0; hop < 4 && !seen.has(number); hop += 1) {
      seen.add(number);
      const issue = await this.call<IssueResponse>("GET", `/repos/${repo}/issues/${number}`, undefined, hop > 0);
      // The issue named is gone or never was, for example a typo: as if none was named.
      if (!issue) return this.unresolvedDuplicate(first!);
      // An issue moved to another repository answers from there. Only this repository's
      // issues speak for the request.
      if (hop > 0 && !inRepo(issue, repo)) return this.unresolvedDuplicate(first!);
      first ??= issue;
      if (issue.state === "open") return { state: "open" };
      if (issue.pull_request) {
        // A merged pull request is a fact whoever merged it: merging takes write access.
        const mergedAt = await this.mergedAt(repo, number, issue);
        if (mergedAt) return { state: "shipped", url: issue.html_url, at: mergedAt };
      }
      // The relay's own issue can be closed only by someone with triage rights. An issue it
      // was pointed at can also be closed by whoever opened it, which proves nothing, unless
      // that is the person who closed the relay's issue.
      if (hop > 0 && !trustedClose(issue, first)) return this.unresolvedDuplicate(first);
      if (issue.pull_request) {
        // A pull request closed without merging shipped nothing.
        return { state: "declined", reason: `the change was closed without merging (${issue.html_url})`, url: issue.html_url };
      }
      if (issue.state_reason === "not_planned") {
        const reason = hop === 0 ? "it is not planned" : "it duplicates an issue that is not planned";
        return { state: "declined", reason: `${reason} (${issue.html_url})`, url: issue.html_url };
      }
      if (issue.state_reason === "duplicate") {
        const next = await this.duplicateOf(repo, number, issue.closed_by?.login, hostOf(first.html_url));
        // Too many comments to be sure which link is current: wait rather than guess.
        if (next === "unsure") return { state: "open" };
        // None named, or one this sink cannot follow: the answer is all there is, as before.
        if (!next) return this.unresolvedDuplicate(first);
        number = next;
        continue;
      }
      const shipped: UpstreamState = { state: "shipped", url: issue.html_url };
      if (issue.closed_at) shipped.at = issue.closed_at;
      return shipped;
    }
    // A loop, or a chain longer than this follows.
    return this.unresolvedDuplicate(first!);
  }

  /** When a pull request merged, asking for the pull request when the issue does not say. */
  private async mergedAt(repo: string, number: string, issue: IssueResponse): Promise<string | undefined> {
    const said = issue.pull_request?.merged_at;
    if (typeof said === "string") return said;
    if (said === null) return undefined;
    const pull = await this.call<{ merged_at?: string | null }>("GET", `/repos/${repo}/pulls/${number}`, undefined, true);
    return typeof pull?.merged_at === "string" ? pull.merged_at : undefined;
  }

  /** A duplicate whose surviving issue cannot be followed: declined, as before 0.22.0. */
  private unresolvedDuplicate(issue: IssueResponse): UpstreamState {
    return { state: "declined", reason: `it duplicates another issue (${issue.html_url})`, url: issue.html_url };
  }

  /**
   * The issue named in the latest "Duplicate of ..." comment by closedBy, the person who
   * closed the issue as a duplicate. Anyone else's comment is ignored, so a passer-by, or a
   * member of the organization without triage rights on the repository, cannot point a
   * request at an issue that shipped. The latest reference wins even when it names another
   * repository or host, which this sink cannot follow (undefined). "unsure" when there were
   * too many comments to read them all.
   */
  private async duplicateOf(
    repo: string,
    number: string,
    closedBy: string | undefined,
    webHost: string | undefined,
  ): Promise<string | "unsure" | undefined> {
    if (!closedBy) return undefined;
    let latest: RegExpExecArray | undefined;
    let complete = false;
    for (let page = 1; page <= 10; page += 1) {
      const comments = await this.call<IssueComment[]>("GET", `/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`);
      if (!Array.isArray(comments)) {
        complete = true;
        break;
      }
      for (const comment of comments) {
        if (comment.user?.login?.toLowerCase() !== closedBy.toLowerCase()) continue;
        // "Duplicate of #N", "Duplicate of owner/name#N", or a link to the issue.
        const m = /^\s*duplicate of\s+(?:(?:([\w.-]+\/[\w.-]+))?#(\d+)|https?:\/\/([^/\s]+)\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+))\b/im.exec(comment.body ?? "");
        if (m) latest = m;
      }
      if (comments.length < 100) {
        complete = true;
        break;
      }
    }
    if (!complete) return "unsure";
    if (!latest) return undefined;
    const host = latest[3];
    if (host !== undefined && (webHost === undefined || host.toLowerCase() !== webHost)) return undefined;
    const named = latest[1] ?? latest[4];
    const n = latest[2] ?? latest[5];
    if (!n || n === number || (named && named.toLowerCase() !== repo.toLowerCase())) return undefined;
    return n;
  }

  /** With missingIsNull, a 404 or 410 answers null instead of throwing. */
  private async call<T>(method: string, path: string, body?: unknown): Promise<T>;
  private async call<T>(method: string, path: string, body: unknown, missingIsNull: boolean): Promise<T | null>;
  private async call<T>(method: string, path: string, body?: unknown, missingIsNull = false): Promise<T | null> {
    const init: RequestInit = {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${this.token}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "agent-change-requests-relay",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    // Well under a relay claim (10 minutes by default), so a hung connection never outlives it.
    init.signal = AbortSignal.timeout(60_000);
    const res = await this.fetchImpl(`${this.apiBase}${path}`, init);
    if (missingIsNull && (res.status === 404 || res.status === 410)) return null;
    if (!res.ok) throw new Error(`GitHub ${method} ${path} failed with ${res.status}.`);
    return (await res.json()) as T;
  }
}
