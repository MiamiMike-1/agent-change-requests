import { countedUpstream } from "./types.js";
import type { ChangeRequestRecord, Evidence, Gap, InitiatedBy, RequesterRelationship, Stage, TargetType } from "./types.js";

const HOUR_MS = 60 * 60 * 1000;
const GAP_FOLLOW_UP_MS = 30 * 60 * 1000;

export interface ScorecardRow {
  requestId: string;
  title: string;
  kind: ChangeRequestRecord["kind"];
  origin: ChangeRequestRecord["origin"];
  about: ChangeRequestRecord["about"];
  status: ChangeRequestRecord["status"];
  version: string | null;
  /** Latest confirmation outcome, or null when unconfirmed. */
  confirmation: "pass" | "fail" | null;
  pickedUp: boolean;
  times: Record<Stage, string | null>;
  approximate: Stage[];
  /** requested to live. */
  hoursToLive: number | null;
  /** approved to built (pull request opened). */
  buildHours: number | null;
  /** requested to approved, plus built to published: the time spent waiting on people. */
  humanHours: number | null;
  /** Failed confirmations on this request. */
  contractFailures: number;
}

export interface ScorecardNumbers {
  requests: {
    total: number;
    byOrigin: Record<string, number>;
    byKind: Record<string, number>;
    byAbout: Record<string, number>;
  };
  live: { shipped: number; of: number };
  medianHoursToLive: number | null;
  medianBuildHours: number | null;
  medianHumanHours: number | null;
  confirmedFixed: { pass: number; fail: number; unconfirmed: number; of: number };
  adopted: { count: number; of: number };
  contractFailures: number;
  pickedUp: { count: number; of: number };
  gaps: { total: number; byWeek: Record<string, Record<string, number>>; followedByRequestWithin30Min: number };
}

export interface Scorecard {
  ledger: ScorecardRow[];
  numbers: ScorecardNumbers;
  markdown: string;
}

export interface ScorecardOptions {
  /** IANA time zone for the dates in the markdown table. Default UTC. */
  timeZone?: string;
  /** What to call the user who asks for changes, in the markdown. Default "principal". */
  principalLabel?: string;
}

function hoursBetween(from: string | undefined, to: string | undefined): number | null {
  if (!from || !to) return null;
  const ms = Date.parse(to) - Date.parse(from);
  return Number.isFinite(ms) ? ms / HOUR_MS : null;
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function round1(value: number | null): number | null {
  return value === null ? null : Math.round(value * 10) / 10;
}

function count<T>(items: T[], key: (item: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) out[key(item)] = (out[key(item)] ?? 0) + 1;
  return out;
}

/** Monday of the UTC week that holds the given time, as YYYY-MM-DD. */
function weekOf(iso: string): string {
  const d = new Date(iso);
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day);
  return d.toISOString().slice(0, 10);
}

export function scorecardRow(record: ChangeRequestRecord): ScorecardRow {
  const s = record.stages;
  const latest = record.confirmations.at(-1);
  const waitBefore = hoursBetween(s.requested, s.approved);
  const waitAfter = hoursBetween(s.built, s.published);
  return {
    requestId: record.requestId,
    title: record.title,
    kind: record.kind,
    origin: record.origin,
    about: record.about,
    status: record.status,
    version: record.version ?? null,
    confirmation: latest?.outcome ?? null,
    pickedUp: record.pickedUp,
    times: {
      requested: s.requested,
      approved: s.approved ?? null,
      built: s.built ?? null,
      merged: s.merged ?? null,
      published: s.published ?? null,
      live: s.live ?? null,
      confirmed: s.confirmed ?? null,
      adopted: s.adopted ?? null,
    },
    approximate: [...record.approximate],
    hoursToLive: hoursBetween(s.requested, s.live),
    buildHours: hoursBetween(s.approved, s.built),
    humanHours: waitBefore !== null && waitAfter !== null ? waitBefore + waitAfter : null,
    contractFailures: record.confirmations.filter((c) => c.outcome === "fail").length,
  };
}

export function computeScorecard(
  records: ChangeRequestRecord[],
  gaps: Gap[],
  options: ScorecardOptions = {},
): Scorecard {
  const ordered = [...records].sort(
    (a, b) => Date.parse(a.stages.requested) - Date.parse(b.stages.requested) || a.requestId.localeCompare(b.requestId),
  );
  const ledger = ordered.map(scorecardRow);
  const shipped = ledger.filter((r) => r.status === "shipped");
  const live = ledger.filter((r) => r.times.live !== null);

  const pass = shipped.filter((r) => r.confirmation === "pass").length;
  const fail = shipped.filter((r) => r.confirmation === "fail").length;

  const byWeek: Record<string, Record<string, number>> = {};
  let followed = 0;
  for (const gap of gaps) {
    const week = (byWeek[weekOf(gap.at)] ??= {});
    week[gap.reason] = (week[gap.reason] ?? 0) + 1;
    const t = Date.parse(gap.at);
    const hit = records.some(
      (r) => r.principal === gap.principal && Date.parse(r.createdAt) >= t && Date.parse(r.createdAt) - t <= GAP_FOLLOW_UP_MS,
    );
    if (hit) followed += 1;
  }

  const numbers: ScorecardNumbers = {
    requests: {
      total: ledger.length,
      byOrigin: count(ledger, (r) => r.origin),
      byKind: count(ledger, (r) => r.kind),
      byAbout: count(ledger, (r) => r.about),
    },
    live: { shipped: shipped.length, of: ledger.length },
    medianHoursToLive: round1(median(live.flatMap((r) => (r.hoursToLive === null ? [] : [r.hoursToLive])))),
    medianBuildHours: round1(median(ledger.flatMap((r) => (r.buildHours === null ? [] : [r.buildHours])))),
    medianHumanHours: round1(median(ledger.flatMap((r) => (r.humanHours === null ? [] : [r.humanHours])))),
    confirmedFixed: { pass, fail, unconfirmed: shipped.length - pass - fail, of: shipped.length },
    adopted: { count: shipped.filter((r) => r.times.adopted !== null).length, of: shipped.length },
    contractFailures: ledger.reduce((n, r) => n + r.contractFailures, 0),
    pickedUp: { count: shipped.filter((r) => r.pickedUp).length, of: shipped.length },
    gaps: { total: gaps.length, byWeek, followedByRequestWithin30Min: followed },
  };

  return { ledger, numbers, markdown: renderMarkdown(ledger, numbers, options) };
}

function renderMarkdown(ledger: ScorecardRow[], n: ScorecardNumbers, options: ScorecardOptions): string {
  const timeZone = options.timeZone ?? "UTC";
  const principal = options.principalLabel ?? "principal";
  const fmt = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone });
  const cell = (row: ScorecardRow, stage: Stage) => {
    const t = row.times[stage];
    if (!t) return "";
    return fmt.format(new Date(t)) + (row.approximate.includes(stage) ? "~" : "");
  };
  const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const label = (origin: string) => (origin === "principal" ? principal : origin);

  const lines = [
    "| # | Request | Kind, origin | Status | Requested | Approved | Built | Merged | Published | Live | Confirmed | Adopted |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|",
    ...ledger.map((r, i) => {
      const status = r.status === "shipped" && r.version ? `shipped ${r.version}` : r.status;
      const stages: Stage[] = ["requested", "approved", "built", "merged", "published", "live", "confirmed", "adopted"];
      return `| ${i + 1} | ${esc(r.title)} | ${r.kind}, ${label(r.origin)} | ${status} | ${stages.map((s) => cell(r, s)).join(" | ")} |`;
    }),
    "",
    `Dates are in ${timeZone}; ~ marks an approximate time.`,
    "",
  ];

  const hours = (h: number | null) => (h === null ? "n/a" : `${h} h`);
  const origins = Object.entries(n.requests.byOrigin)
    .map(([k, v]) => `${v} ${label(k)}`)
    .join(", ");
  const spec = n.requests.byAbout.spec ?? 0;
  lines.push(
    `- Requests: ${n.requests.total}${origins ? ` (${origins})` : ""}`,
    `- About the spec: ${spec}`,
    `- Live: ${n.live.shipped} of ${n.live.of}`,
    `- Median request to live: ${hours(n.medianHoursToLive)}`,
    `- Median build time (approved to pull request): ${hours(n.medianBuildHours)}`,
    `- Median human time (request to approval, plus pull request to publish): ${hours(n.medianHumanHours)}`,
    `- Confirmed fixed: ${n.confirmedFixed.pass} of ${n.confirmedFixed.of} shipped (${n.confirmedFixed.fail} failed, ${n.confirmedFixed.unconfirmed} unconfirmed)`,
    `- Adopted: ${n.adopted.count} of ${n.adopted.of} shipped`,
    `- Contract failures: ${n.contractFailures}`,
    `- Picked up by the requester: ${n.pickedUp.count} of ${n.pickedUp.of} shipped`,
    `- Gaps logged: ${n.gaps.total}, ${n.gaps.followedByRequestWithin30Min} followed by a request within 30 minutes`,
  );
  return lines.join("\n");
}

/**
 * The server-wide figures from SEP section 13: what `changeRequests/scorecard` returns.
 * Counts only, never a request's content or who asked, so any caller may read it.
 */
export interface ServerScorecard {
  /** When the figures were computed. */
  asOf: string;
  /** Requests this server has received, duplicates included. */
  requests: number;
  /** Distinct principals behind those requests. All anonymous callers count as one. */
  principals: number;
  /** Requests by current status. */
  byStatus: Partial<Record<ChangeRequestRecord["status"], number>>;
  shipped: number;
  /** Median hours from requested to live, over shipped requests with both times. */
  medianHoursToLive: number | null;
  /**
   * Requester confirmations of shipped requests. A request counts as fixed only when its
   * latest confirmation is pass. Confirmations from requesters the operator controls are
   * counted, and byRelationship says how many there are. Ineligible requests have no
   * principal that could confirm them: the anonymous ones.
   */
  confirmations: {
    pass: number;
    fail: number;
    unconfirmed: number;
    ineligible: number;
    /** Distinct principals whose confirmations are counted. */
    principals: number;
    /**
     * Confirmed requests (pass or fail) by the evidence of their latest confirmation:
     * an exact replay of the test, behavior seen in normal use, or the requester's
     * judgment. unspecified: the confirmation did not say.
     */
    byEvidence: Record<Evidence | "unspecified", number>;
    /**
     * Whole days since going live for the eligible shipped requests still unconfirmed:
     * the median and the oldest, or null when none is waiting.
     */
    unconfirmedDays: { median: number | null; oldest: number | null };
    /**
     * Confirmed requests by what started the latest check (SEP section 11): the user, a
     * scheduled job, ordinary use, or an agent acting on the reminder. unspecified: not said.
     */
    byInitiator: Record<InitiatedBy | "unspecified", number>;
    /**
     * pass and fail by who controls the requester relative to this server. Only
     * independently_controlled may back a figure labeled "independently confirmed".
     */
    byRelationship: Record<RequesterRelationship, { pass: number; fail: number }>;
  };
  /** Eligible shipped requests whose requester reported using the change. */
  adopted: number;
  /**
   * Requests and shipped requests by what they are about: the target type, or unspecified
   * for a request that named no target. Separates requests about this server (tool,
   * resource, prompt, server) from requests about an extension.
   */
  byTarget: Partial<Record<TargetType | "unspecified", TargetCount>>;
  /**
   * Requests this server passed on to an extension's maintainers' endpoint. Each is also
   * counted on that endpoint's scorecard, so a reader adding scorecards up counts it once.
   * A request only mirrored to an issue tracker is not relayed in this sense. Left out, here
   * and in byTarget, while a relay link from before 0.16.0 cannot be classified: a reader
   * takes a missing count as not known.
   */
  relayed?: number;
  /** Those of the relayed requests whose current status is shipped. */
  relayedShipped?: number;
}

/**
 * One byTarget entry. relayed and relayedShipped are the part of requests and shipped that
 * was passed on to an extension's maintainers, so a reader can leave exactly those out.
 */
export interface TargetCount {
  requests: number;
  shipped: number;
  relayed?: number;
  relayedShipped?: number;
}

export interface ServerScorecardOptions {
  /** Who controls a principal relative to this server. Default: unknown for every principal. */
  requesterRelationship?: (principal: string) => RequesterRelationship;
  now?: () => Date;
}

export function computeServerScorecard(records: ChangeRequestRecord[], options: ServerScorecardOptions = {}): ServerScorecard {
  const relationship = options.requesterRelationship ?? (() => "unknown" as const);
  const anonymous = (r: ChangeRequestRecord) => r.anonymous === true;
  const shipped = records.filter((r) => r.status === "shipped");
  const latest = (r: ChangeRequestRecord) => r.confirmations.at(-1)?.outcome;
  // An anonymous request has no principal to remind, so it counts only once its ticket
  // holder has confirmed it (SEP sections 11 and 13). Until then it is ineligible.
  const eligible = shipped.filter((r) => !anonymous(r) || latest(r) !== undefined);
  const pass = eligible.filter((r) => latest(r) === "pass").length;
  const fail = eligible.filter((r) => latest(r) === "fail").length;
  const byRelationship: ServerScorecard["confirmations"]["byRelationship"] = {
    operator_controlled: { pass: 0, fail: 0 },
    independently_controlled: { pass: 0, fail: 0 },
    unknown: { pass: 0, fail: 0 },
  };
  for (const r of eligible) {
    const outcome = latest(r);
    if (!outcome) continue;
    // Nobody can say who holds a ticket.
    const who = anonymous(r) ? "unknown" : relationship(r.principal);
    (byRelationship[who] ?? byRelationship.unknown)[outcome] += 1;
  }
  const byStatus: ServerScorecard["byStatus"] = {};
  for (const r of records) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
  // One link that cannot be classified makes every relayed count unknown: a partial count
  // would let a reader subtract too little and present the result as a total.
  const relayKnown = records.every((r) => countedUpstream(r.upstream) !== undefined);
  const byTarget: ServerScorecard["byTarget"] = {};
  for (const r of records) {
    const entry = (byTarget[r.target?.type ?? "unspecified"] ??= relayKnown
      ? { requests: 0, shipped: 0, relayed: 0, relayedShipped: 0 }
      : { requests: 0, shipped: 0 });
    const isShipped = r.status === "shipped";
    entry.requests += 1;
    if (isShipped) entry.shipped += 1;
    if (relayKnown && countedUpstream(r.upstream)) {
      entry.relayed! += 1;
      if (isShipped) entry.relayedShipped! += 1;
    }
  }
  const nowDate = options.now?.() ?? new Date();
  const waiting = eligible
    .filter((r) => latest(r) === undefined)
    .flatMap((r) => {
      const live = Date.parse(r.stages.live ?? r.updatedAt);
      return Number.isNaN(live) ? [] : [Math.max(0, Math.floor((nowDate.getTime() - live) / 86_400_000))];
    });
  const hours = shipped.flatMap((r) => {
    const h = hoursBetween(r.stages.requested, r.stages.live);
    return h === null ? [] : [h];
  });
  return {
    asOf: nowDate.toISOString(),
    requests: records.length,
    principals: new Set(records.map((r) => r.principal)).size,
    byStatus,
    shipped: shipped.length,
    medianHoursToLive: round1(median(hours)),
    confirmations: {
      pass,
      fail,
      unconfirmed: eligible.length - pass - fail,
      ineligible: shipped.length - eligible.length,
      principals: new Set(eligible.filter((r) => latest(r) !== undefined).map((r) => r.principal)).size,
      byEvidence: byEvidence(eligible),
      byInitiator: byInitiator(eligible),
      byRelationship,
      unconfirmedDays: { median: waiting.length ? Math.floor(median(waiting)!) : null, oldest: waiting.length ? Math.max(...waiting) : null },
    },
    adopted: eligible.filter((r) => r.stages.adopted !== undefined).length,
    byTarget,
    ...(relayKnown
      ? {
          relayed: records.filter((r) => countedUpstream(r.upstream)).length,
          relayedShipped: shipped.filter((r) => countedUpstream(r.upstream)).length,
        }
      : {}),
  };
}

function byInitiator(records: ChangeRequestRecord[]): Record<InitiatedBy | "unspecified", number> {
  const out: Record<InitiatedBy | "unspecified", number> = { user: 0, schedule: 0, use: 0, notice: 0, unspecified: 0 };
  for (const r of records) {
    const c = r.confirmations.at(-1);
    if (c) out[c.initiatedBy ?? "unspecified"] += 1;
  }
  return out;
}

function byEvidence(records: ChangeRequestRecord[]): Record<Evidence | "unspecified", number> {
  const out: Record<Evidence | "unspecified", number> = { replay: 0, observed: 0, judgment: 0, unspecified: 0 };
  for (const r of records) {
    const c = r.confirmations.at(-1);
    if (c) out[c.evidence ?? "unspecified"] += 1;
  }
  return out;
}
