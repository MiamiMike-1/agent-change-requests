/**
 * Client support for the changes feed (SEP section 12).
 *
 * - Reads the whole of changeRequests/changes and keeps what it has not recorded yet.
 * - Records breaking and deprecated entries where a later session will find them, and
 *   hands them to onChange so the client can tell the user. Additions and fixes are kept
 *   out of that path, so they never interrupt.
 * - Gives the model one whats_new tool whose input matches the method's parameters.
 *
 * Reading the feed sends nothing about the user, so it does not need submission consent.
 * The extension is advertised on the call only when consent allows it.
 */
import { readJsonFile, readLocked, withFileLock, writePrivateJson } from "./json-file.js";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { discoverSettings, knownSettings } from "./discover.js";
import type { ChangeEntry, ChangesPage, ChangesQuery } from "./types.js";

const CLIENT_CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";

/** The changes line servers add while breaking or deprecated entries are unread. */
export const CHANGES_NOTICE_LINE = /\b(\d+) changes? may affect your use of this server\b/;

/** The update line servers add while updates wait (SEP section 7). Internal: client.ts uses it. */
export const UPDATE_NOTICE_LINE = /\b(\d+) of your change requests (?:has|have) an update\b/;

/** The reminder line for shipped requests not yet confirmed (SEP section 7). Internal. */
export const UNCONFIRMED_NOTICE_LINE = /\b(\d+) of your shipped change requests (?:has|have) not been checked\b/;

const NOTICE_PATTERNS = [UPDATE_NOTICE_LINE, UNCONFIRMED_NOTICE_LINE, CHANGES_NOTICE_LINE];

/**
 * The notice lines at the end of a text block, and the text before them. A server puts
 * its notice lines at the end of the result (SEP section 7), as a block of their own or
 * as the last lines of its text. A line that quotes the wording earlier in a block is
 * ordinary output. Internal: client.ts uses it to find and remove notices.
 */
export function trailingNotices(text: string): { body: string; notices: string[] } {
  // Each line keeps its own terminator, so the app's text before the notices is returned
  // as it was, line endings included, less only the break before the first notice.
  const lines = text.split(/(?<=\n)/);
  const notices: string[] = [];
  let end = lines.length;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!.trim();
    if (line === "") continue;
    if (!NOTICE_PATTERNS.some((p) => p.test(line))) break;
    notices.unshift(line);
    end = i;
  }
  if (!notices.length) return { body: text, notices };
  // Drop the blank lines and the break before the first notice, walking back (a regex
  // over a long run of blank lines would take quadratic time).
  let keep = end;
  while (keep > 0 && lines[keep - 1]!.trim() === "") keep -= 1;
  const body = lines.slice(0, keep).join("");
  return { body: body.endsWith("\r\n") ? body.slice(0, -2) : body.endsWith("\n") ? body.slice(0, -1) : body, notices };
}

/** The first notice line in content that matches pattern, or undefined. Internal. */
export function noticeIn(content: unknown[], pattern: RegExp): string | undefined {
  let last: string | undefined;
  for (const c of content) {
    const text = (c as { type?: string; text?: unknown }).text;
    if ((c as { type?: string }).type !== "text" || typeof text !== "string") continue;
    // The last one: a server appends its notice after anything the app's text quoted.
    const found = trailingNotices(text).notices.filter((n) => pattern.test(n)).pop();
    if (found) last = found;
  }
  return last;
}

/** content with its notice lines removed; a block left empty is dropped. Internal. */
export function withoutNotices(content: unknown[]): unknown[] {
  const out: unknown[] = [];
  for (const c of content) {
    const text = (c as { type?: string; text?: unknown }).text;
    if ((c as { type?: string }).type !== "text" || typeof text !== "string") {
      out.push(c);
      continue;
    }
    const { body, notices } = trailingNotices(text);
    if (notices.length === 0) out.push(c);
    else if (body.trim() !== "") out.push({ ...(c as object), text: body });
  }
  return out;
}

export interface ChangesLedgerData {
  /** currentVersion at the last check. Kept for reference: a check reads the whole feed, since an entry can be published under a version already seen. */
  lastVersion?: string;
  /** Breaking and deprecated entries seen so far, newest first. */
  notices: ChangeEntry[];
}

export interface ChangesLedger {
  load(): ChangesLedgerData;
  save(data: ChangesLedgerData): void;
}

export class MemoryChangesLedger implements ChangesLedger {
  private data: ChangesLedgerData = { notices: [] };
  load(): ChangesLedgerData {
    return structuredClone(this.data);
  }
  save(data: ChangesLedgerData): void {
    this.data = structuredClone(data);
  }
}

const time = (e: ChangeEntry) => {
  const t = typeof e.publishedAt === "string" ? Date.parse(e.publishedAt) : NaN;
  return Number.isNaN(t) ? -Infinity : t;
};

/**
 * Applies what a session saved to what is on disk: every distinct notice from either is
 * kept, newest first by publication time (notices without one last, in their order). When
 * base (the snapshot the session loaded) is given, lastVersion takes the saved value only
 * if the session changed it; otherwise, and without a base, the saved value wins when set.
 * No versions are compared, since a server may order its versions its own way.
 */
export function mergeChangesLedgers(disk: ChangesLedgerData, saving: ChangesLedgerData, base?: ChangesLedgerData): ChangesLedgerData {
  const seen = new Set<string>();
  // A missing or null publishedAt is "" on both sides, so one notice is not kept twice.
  const notices = [...saving.notices, ...disk.notices].map(normalNotice).filter((e) => {
    // Keys sorted, so the same notice saved with its fields in another order is one.
    const key = JSON.stringify(canonical(e));
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const order = notices.map((e, i) => ({ e, i, t: time(e) }));
  order.sort((a, b) => (a.t === b.t ? a.i - b.i : b.t > a.t ? 1 : -1));
  const out: ChangesLedgerData = { notices: order.map((x) => x.e) };
  const changed = !base || saving.lastVersion !== base.lastVersion;
  const lastVersion = changed ? saving.lastVersion ?? disk.lastVersion : disk.lastVersion ?? saving.lastVersion;
  if (lastVersion) out.lastVersion = lastVersion;
  return out;
}

/** The value with every object's keys sorted, for comparing saved JSON. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  // No prototype, so an own "__proto__" key stays a key.
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value).sort()) out[key] = canonical((value as Record<string, unknown>)[key]);
  return out;
}

function normalNotice(e: ChangeEntry): ChangeEntry {
  return typeof e.publishedAt === "string" ? e : { ...e, publishedAt: "" };
}

const isNotice = (e: unknown): e is ChangeEntry =>
  !!e &&
  typeof e === "object" &&
  typeof (e as ChangeEntry).version === "string" &&
  typeof (e as ChangeEntry).summary === "string" &&
  // 0.7.7 saved a null publishedAt a server sent; such a file still loads.
  ((e as ChangeEntry).publishedAt == null || typeof (e as ChangeEntry).publishedAt === "string");

/** Whether a parsed file is a changes ledger; one that is not is set aside, not replaced. */
function isChanges(d: Record<string, unknown>): boolean {
  const { notices, lastVersion } = d;
  if (lastVersion !== undefined && typeof lastVersion !== "string") return false;
  return notices === undefined || (Array.isArray(notices) && notices.every(isNotice));
}

function parseChanges(parsed: Record<string, unknown> | undefined): ChangesLedgerData {
  const notices = parsed?.["notices"];
  // 0.7.7 could save a null publishedAt; it reads back as "" (no time), as the type allows.
  const data: ChangesLedgerData = {
    notices: Array.isArray(notices)
      ? (notices as ChangeEntry[]).map((e) => (e.publishedAt == null ? { ...e, publishedAt: "" } : e))
      : [],
  };
  if (typeof parsed?.["lastVersion"] === "string") data.lastVersion = parsed["lastVersion"];
  return data;
}

/** One JSON file per server, kept next to the request ledger, and kept as FileLedger keeps its file (private, locked for writes, never silently replaced). */
export class FileChangesLedger implements ChangesLedger {
  private readonly bases = new WeakMap<ChangesLedgerData, ChangesLedgerData>();
  constructor(private readonly path: string) {}
  load(): ChangesLedgerData {
    const data = parseChanges(readJsonFile(this.path, isChanges));
    this.bases.set(data, structuredClone(data));
    return data;
  }
  save(data: ChangesLedgerData): void {
    withFileLock(this.path, (lock) =>
      writePrivateJson(this.path, mergeChangesLedgers(parseChanges(readLocked(this.path, isChanges)), data, this.bases.get(data)), lock),
    );
    this.bases.set(data, structuredClone(data));
  }
}

export interface ChangesFeedOptions {
  /** The identifier the server advertises, e.g. "com.example/change-requests". */
  extensionId: string;
  /**
   * Whether the user or operator enabled the extension for this server. It decides whether
   * a call advertises the extension, and whether inspect() acts on a notice; read() and
   * check() work without it.
   */
  consent?: boolean | (() => boolean);
  ephemeral?: boolean;
  serverName?: string;
  ledger?: ChangesLedger;
  /**
   * The tools, resources, or prompts this client uses. When given, only breaking and
   * deprecated entries that name one of them (or name no target) are surfaced.
   */
  targets?: string[] | (() => string[]);
  /** Called once per newly seen breaking or deprecated entry. Tell the user here. */
  onChange?: (entry: ChangeEntry) => void | Promise<void>;
  /** Name of the model-facing tool. Default whats_new. */
  toolName?: string;
}

export interface ChangesCheck {
  currentVersion: string;
  /** Every entry in the feed, newest first (before 0.9.0: only those after the last version seen). After a restart, what the second read returned, with what only the first returned when the second did not finish. */
  changes: ChangeEntry[];
  /** The breaking and deprecated entries among them that affect this client's targets and were not recorded before. After a restart, those of both reads. */
  notable: ChangeEntry[];
  /** Set when the ledger could not record this check; the next check reads the feed again and reports the same entries, onChange included. */
  notRecorded?: Error;
  /**
   * Set when inspect() stopped before a page because consent was withdrawn. The pages
   * it did not read hold nothing it announced; call check() once consent returns.
   */
  stopped?: true;
  /**
   * Set when the check stopped before the end of the feed because the server repeated a
   * cursor or sent more pages than a check reads (100). What it read is recorded and
   * announced; lastVersion is left as it was, and the next check starts from the top again.
   */
  incomplete?: true;
}

/** Most pages one check reads: a server that never ends its cursor stops there. */
const MAX_CHECK_PAGES = 100;

/** Whether an entry is one a client should surface to the user. */
export function isNotable(entry: ChangeEntry): boolean {
  return entry.breaking || entry.type === "deprecated" || entry.type === "removed";
}

/** The unread changes count a result carries, in _meta or in the text line. 0 when none. */
export function changesCount(result: { content?: unknown[]; _meta?: Record<string, unknown> }, extensionId: string): number {
  const fromMeta = (result._meta?.[extensionId] as { changes?: unknown } | undefined)?.changes;
  if (typeof fromMeta === "number") return fromMeta;
  for (const c of result.content ?? []) {
    const text = (c as { type?: string; text?: unknown }).text;
    if ((c as { type?: string }).type !== "text" || typeof text !== "string") continue;
    const line = trailingNotices(text).notices.find((n) => CHANGES_NOTICE_LINE.test(n));
    const match = line ? CHANGES_NOTICE_LINE.exec(line) : null;
    if (match) return Number(match[1]);
  }
  return 0;
}

/**
 * Thrown by ChangesFeed.check() when a page fails to load, or an onChange callback
 * throws. partial has what the check read and surfaced before that: its notable entries
 * are recorded already, so a later check() will not list them again.
 */
export class ChangesCheckError extends Error {
  readonly partial: ChangesCheck;
  constructor(cause: unknown, partial: ChangesCheck) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "ChangesCheckError";
    this.partial = partial;
  }
}

/** Whether the server refused a call's parameters (SEP section 10): for a later page, its cursor. */
function isRefusedCursor(error: unknown): boolean {
  const e = error as { code?: unknown; data?: { reason?: unknown } | null } | null;
  return e?.code === -32602 && e.data?.reason === "invalid_params";
}

export class ChangesFeed {
  private readonly client: Client;
  private readonly options: ChangesFeedOptions;
  private readonly ledger: ChangesLedger;

  constructor(client: Client, options: ChangesFeedOptions) {
    this.client = client;
    this.options = options;
    this.ledger = options.ledger ?? new MemoryChangesLedger();
  }

  /**
   * True when the server advertises the extension with changes: true, at initialize or in
   * an earlier discover().
   */
  available(): boolean {
    return knownSettings(this.client, this.options.extensionId)?.changes === true;
  }

  /** Asks server/discover when initialize did not name the extension. Then as available(). */
  async discover(): Promise<boolean> {
    return (await discoverSettings(this.client, this.options.extensionId))?.changes === true;
  }

  /** One page of changeRequests/changes. */
  async read(query: ChangesQuery = {}): Promise<ChangesPage> {
    if (!this.available()) throw new Error("This server does not offer the changes feed.");
    const params: Record<string, unknown> = { ...query };
    if (this.advertise()) {
      params._meta = { [CLIENT_CAPABILITIES_META_KEY]: { extensions: { [this.options.extensionId]: {} } } };
    }
    return (await this.client.request({ method: "changeRequests/changes", params } as never, ResultSchema)) as unknown as ChangesPage;
  }

  /**
   * Reads the whole feed, records the notable entries not recorded before in the ledger,
   * calls onChange for each, and saves currentVersion as lastVersion. It reads every
   * page with no filter, because a deprecation can be published under a version this
   * client already saw, and the server counts an entry as read only once it is delivered.
   * Each page is recorded and surfaced as it arrives, so a later page that fails does not
   * lose entries the server already counts as read; the error is then thrown, and
   * lastVersion is saved only after the last page. A server that repeats a cursor, or sends
   * more than 100 pages, ends the check with incomplete set. When the server refuses the
   * cursor of a later page (invalid_params: its feed changed under the read), the check
   * reads the feed again from the first page, once, and changes holds that second read
   * alone; nothing already announced is announced again.
   */
  async check(): Promise<ChangesCheck> {
    return this.run(() => true);
  }

  /** check(), stopping before the next page or callback once mayGoOn() is false. */
  private async run(mayGoOn: () => boolean): Promise<ChangesCheck> {
    const before = this.ledger.load();
    const watched = this.targets();
    const affects = (e: ChangeEntry) =>
      !watched || !e.changed?.length || e.changed.some((t) => t.type === "server" || (t.name !== undefined && watched.includes(t.name)));
    // Two entries with the same words about different targets, published apart, or with
    // different removal dates, are two notices.
    const key = (e: ChangeEntry) =>
      JSON.stringify(
        canonical({
          version: e.version,
          type: e.type,
          summary: e.summary,
          publishedAt: e.publishedAt ?? "",
          breaking: e.breaking === true,
          removeAfter: e.removeAfter ?? "",
          changed: e.changed ?? [],
        }),
      );
    const known = new Set(before.notices.map(key));
    const changes: ChangeEntry[] = [];
    const notable: ChangeEntry[] = [];
    let currentVersion = before.lastVersion ?? "";
    let recordError: unknown;
    let callbackError: unknown;
    const partial = (): ChangesCheck => {
      const out: ChangesCheck = { currentVersion, changes, notable };
      if (recordError !== undefined) out.notRecorded = recordError instanceof Error ? recordError : new Error(String(recordError));
      if (stopped) out.stopped = true;
      if (incomplete) out.incomplete = true;
      return out;
    };
    let cursor: string | undefined;
    let again = false;
    let stopped = false;
    let incomplete = false;
    const cursors = new Set<string>();
    let pages = 0;
    // What the read before a restart returned. undefined until the check has restarted.
    let earlier: ChangeEntry[] | undefined;
    // What both reads returned, newest first: the second read's entries in the feed's order,
    // and each entry only the first returned before the first one published earlier than it.
    const both = (): ChangeEntry[] => {
      const whole = (e: ChangeEntry) => key(e) + JSON.stringify([e.changelogUri ?? "", e.changeRequestIds ?? []]);
      const reread = new Set(changes.map(whole));
      const out = [...changes];
      for (const e of (earlier ?? []).filter((x) => !reread.has(whole(x)))) {
        const at = out.findIndex((o) => time(o) < time(e));
        out.splice(at < 0 ? out.length : at, 0, e);
      }
      return out;
    };
    // Pages arrive newest first, so entries are in order until a restart reads some again.
    const newestFirst = (list: ChangeEntry[]): ChangeEntry[] => {
      if (!earlier) return list;
      const at = new Map<string, number>();
      both().forEach((e, n) => at.has(key(e)) || at.set(key(e), n));
      return [...list].sort((a, b) => (at.get(key(a)) ?? -1) - (at.get(key(b)) ?? -1));
    };
    // For a second read that did not finish: what the first returned and it did not get to.
    const keepEarlier = (): void => {
      if (earlier) changes.splice(0, changes.length, ...both());
    };
    do {
      // Consent withdrawn while a notice-started read runs: read and announce no more.
      if (!mayGoOn()) {
        stopped = true;
        break;
      }
      again = false;
      const query: ChangesQuery = {};
      if (cursor) query.cursor = cursor;
      let page: ChangesPage;
      try {
        page = await this.read(query);
      } catch (error) {
        if (cursor && !earlier && isRefusedCursor(error)) {
          // The next pass has no cursor: it reads the first page again, with a fresh bound.
          earlier = changes.splice(0);
          cursor = undefined;
          cursors.clear();
          pages = 0;
          again = true;
          continue;
        }
        // What earlier pages surfaced is recorded already; hand it back with the error.
        keepEarlier();
        throw new ChangesCheckError(error, partial());
      }
      changes.push(...page.changes);
      currentVersion = page.currentVersion;
      cursor = typeof page.nextCursor === "string" && page.nextCursor !== "" ? page.nextCursor : undefined;
      pages += 1;
      // A cursor seen before would read the same pages again, with no end.
      if (cursor && (cursors.has(cursor) || pages >= MAX_CHECK_PAGES)) {
        cursor = undefined;
        incomplete = true;
      }
      if (cursor) cursors.add(cursor);
      const last = !cursor && !incomplete;
      const fresh = page.changes.filter((e) => {
        if (!isNotable(e) || !affects(e) || known.has(key(e))) return false;
        // An entry can come back on a later page when one is published between two reads.
        known.add(key(e));
        return true;
      });
      // The server has answered: tell the user even if the ledger cannot record it now.
      if (fresh.length || (last && currentVersion)) {
        try {
          const after = this.ledger.load();
          // Newest first, as the feed lists them: this page goes after the earlier pages.
          const recordedThisCheck = after.notices.filter((n) => notable.some((e) => key(e) === key(n))).length;
          after.notices = [
            ...newestFirst([...after.notices.slice(0, recordedThisCheck), ...fresh]),
            ...after.notices.slice(recordedThisCheck),
          ];
          if (last && currentVersion) after.lastVersion = currentVersion;
          this.ledger.save(after);
        } catch (error) {
          recordError ??= error;
        }
      }
      notable.splice(0, notable.length, ...newestFirst([...notable, ...fresh]));
      // Every entry is announced even if a callback for another one fails.
      // A page already read is announced in full, even if consent is withdrawn meanwhile:
      // the server counts it as read, and announcing it sends nothing. The check stops
      // before the next page.
      for (const entry of fresh) {
        try {
          await this.options.onChange?.(entry);
        } catch (error) {
          callbackError ??= error;
        }
      }
    } while (cursor || again);
    if (stopped || incomplete) keepEarlier();

    if (callbackError !== undefined) throw new ChangesCheckError(callbackError, partial());
    return partial();
  }

  /** Breaking and deprecated entries recorded so far, for the user or a later session. */
  notices(): ChangeEntry[] {
    return this.ledger.load().notices;
  }

  /** Looks at any result; when it announces unread changes, runs check(). */
  async inspect(result: { content?: unknown[]; _meta?: Record<string, unknown> }): Promise<ChangesCheck | null> {
    // Acting on a notice reads the feed, writes the ledger and calls onChange: only with
    // consent, and never in an ephemeral session. read() and check() stay usable without it.
    if (!this.advertise()) return null;
    if (!this.available() || changesCount(result, this.options.extensionId) === 0) return null;
    return this.run(() => this.advertise());
  }

  /** The one tool to show the model. Its description is the client's. */
  tool(): { name: string; description: string; inputSchema: Record<string, unknown> } {
    const server = this.options.serverName ?? "this server";
    return {
      name: this.options.toolName ?? "whats_new",
      description: `What ${server} has shipped since a version or time: additions, changed behavior, deprecations, and removals, newest first. Entries marked breaking can make a call that worked before fail.`,
      inputSchema: {
        type: "object",
        properties: {
          sinceVersion: { type: "string", description: "Only changes after this version." },
          since: { type: "string", description: "Only changes after this ISO 8601 time." },
          cursor: { type: "string", description: "nextCursor from the previous page." },
        },
      },
    };
  }

  /** Runs the tool for the model. Server text is passed through as data. */
  async callTool(args: Record<string, unknown>): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> {
    try {
      const query: ChangesQuery = {};
      if (typeof args.sinceVersion === "string") query.sinceVersion = args.sinceVersion;
      if (typeof args.since === "string") query.since = args.since;
      if (typeof args.cursor === "string") query.cursor = args.cursor;
      const page = await this.read(query);
      const lines = [`Current version: ${page.currentVersion}.`];
      for (const c of page.changes) {
        const flags = [c.breaking ? "breaking" : "", c.removeAfter ? `removal after ${c.removeAfter}` : ""].filter(Boolean).join(", ");
        lines.push(`- ${c.version} ${c.type}${flags ? ` (${flags})` : ""}: ${c.summary}`);
      }
      if (page.changes.length === 0) lines.push("No changes listed.");
      if (page.nextCursor) lines.push(`More after cursor ${page.nextCursor}.`);
      return { content: [{ type: "text", text: lines.join("\n") }] };
    } catch (error) {
      return { content: [{ type: "text", text: `Could not read the changes: ${error instanceof Error ? error.message : "unknown error"}` }], isError: true };
    }
  }

  private advertise(): boolean {
    if (this.options.ephemeral) return false;
    const c = this.options.consent;
    return typeof c === "function" ? c() === true : c === true;
  }

  private targets(): string[] | undefined {
    const t = this.options.targets;
    return typeof t === "function" ? t() : t;
  }
}
