import type { ChangeRecord, ChangeRequestRecord, FeedReader, Gap, ListQuery, Page } from "./types.js";

/**
 * Where an app keeps its change requests. Implement this once per database.
 * migrations/postgres.sql has a schema that fits it. Run the conformance suite in
 * "@agent-change-requests/server/testing" against your implementation.
 */
export interface ChangeRequestStore {
  /**
   * Optional (0.28.0). False for a store that loses its requests when the process ends,
   * such as MemoryStore or SQLite ":memory:". Left unset, a store counts as keeping them,
   * and installChangeRequests() warns when no policyUri publishes retention terms.
   */
  readonly persistent?: boolean;
  /** Store a new record. Must fail if (principal, idempotencyKey) already exists. */
  insert(record: ChangeRequestRecord): Promise<void>;
  /**
   * Replace a stored record by requestId, but only if its stored revision still equals
   * expectedRevision. Return false, and change nothing, when it does not.
   * The record passed in already carries the new revision.
   */
  update(record: ChangeRequestRecord, expectedRevision: number): Promise<boolean>;
  get(requestId: string): Promise<ChangeRequestRecord | null>;
  findByIdempotencyKey(principal: string, idempotencyKey: string): Promise<ChangeRequestRecord | null>;
  /**
   * The given principal's records, newest updatedAt first (ties by requestId),
   * or every principal's records when principal is null (for the builder side).
   */
  list(principal: string | null, query: ListQuery): Promise<Page<ChangeRequestRecord>>;
  /**
   * Optional. Inserts the record only if this principal submitted fewer than cap requests
   * at or after since, checking and inserting as one step, and returns whether it did. It
   * fails like insert on a used (principal, idempotencyKey). Without it the service counts
   * first and inserts after, so concurrent submits can pass the cap by a few.
   */
  insertWithinCap?(record: ChangeRequestRecord, since: string, cap: number): Promise<boolean>;
  /** How many requests this principal submitted at or after the given time. */
  countSubmittedSince(principal: string, since: string): Promise<number>;
  /** createdAt of this principal's oldest request at or after the given time, if any. */
  oldestSubmittedSince(principal: string, since: string): Promise<string | null>;
  countUnread(principal: string): Promise<number>;
  /**
   * Optional, and what keeps merges safe under concurrency. Writes record (a duplicate,
   * whose duplicateOf is survivorId) in place of the stored one as one atomic step, and
   * only if both hold at that moment: the stored request's revision is expectedRevision,
   * and the survivor is another request that exists and is not a duplicate, declined or
   * withdrawn. Lock or
   * serialize both rows, so that A into B and B into A cannot both succeed. Returns
   * "linked" when written, "stale" for a changed revision, "survivor_closed" when the
   * survivor is a duplicate, declined or withdrawn, and "not_found" when either request
   * is missing. Without it, the service writes the mark with update() and undoes it when
   * a check afterwards finds a circle, which merges running at once can still get wrong.
   */
  linkDuplicate?(record: ChangeRequestRecord, expectedRevision: number, survivorId: string): Promise<LinkResult>;
  /**
   * Optional. The requests marked duplicate whose duplicateOf is one of ids (one hop, not
   * the whole chain), any principal, in any order. Index duplicateOf for it. Without it,
   * the service pages through every request to find them.
   */
  duplicatesOf?(ids: string[]): Promise<DuplicateLink[]>;
  insertGap(gap: Gap): Promise<void>;
  listGaps(principal: string | null, since?: string): Promise<Gap[]>;
  /**
   * Optional. Resolves when the store can be reached and is ready for the calls
   * above, and rejects otherwise. It must read no records. The health check
   * uses it; without it, the health check reads one request id that does not exist.
   */
  ping?(): Promise<void>;
}

/** What linkDuplicate did. */
export type LinkResult = "linked" | "stale" | "survivor_closed" | "not_found";

/** A request marked duplicate, as duplicatesOf returns it. */
export interface DuplicateLink {
  requestId: string;
  principal: string;
  duplicateOf: string;
}

/** Statuses a request can be merged into: anything but duplicate, declined and withdrawn. */
export const CLOSED_TO_MERGES = ["duplicate", "declined", "withdrawn"] as const;

/**
 * Where an app keeps its changes feed (SEP section 12) and how far each principal
 * has read it. MemoryStore and SqliteStore implement it next to ChangeRequestStore;
 * a database store can implement both, or the app can pass a separate one.
 */
export interface ChangeFeedStore {
  /** Stores a new entry and gives it the next seq, higher than any before it. Returns the stored entry. */
  appendChange(change: Omit<ChangeRecord, "seq">): Promise<ChangeRecord>;
  /** Entries with seq above afterSeq (all when omitted), highest seq first. */
  listChanges(afterSeq?: number): Promise<ChangeRecord[]>;
  getReader(principal: string): Promise<FeedReader | null>;
  /** Creates or replaces the reader row for reader.principal. */
  putReader(reader: FeedReader): Promise<void>;
  /**
   * Optional (0.27.0). Moves the reader's seenSeq up to seenSeq, never back, and leaves
   * muted as it is; creates the row (muted false) when missing. One step, so two reads or
   * a read and a notice switch running at once cannot undo each other. Without it the
   * service reads and then writes the row.
   */
  advanceReader?(principal: string, seenSeq: number): Promise<void>;
  /**
   * Optional (0.27.0). Sets muted and leaves seenSeq as it is; creates the row at seenSeq
   * when missing. One step, like advanceReader.
   */
  setReaderMuted?(principal: string, muted: boolean, seenSeq: number): Promise<void>;
}

/** True when a store also keeps the changes feed. */
export function isChangeFeedStore(value: unknown): value is ChangeFeedStore {
  const v = value as Partial<ChangeFeedStore> | null;
  return (
    typeof v === "object" &&
    v !== null &&
    typeof v.appendChange === "function" &&
    typeof v.listChanges === "function" &&
    typeof v.getReader === "function" &&
    typeof v.putReader === "function"
  );
}

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 50;

/** Where a page ended: the last record's time in the list's order, and its requestId. */
export interface ListKey {
  /** updatedAt (order "updated") or createdAt (order "created"), in epoch milliseconds. */
  t: number;
  i: string;
}

/**
 * The cursor after this record. Pages carry a position, not an offset, so a record that
 * changes while a caller pages through does not make another one repeat or go missing.
 */
export function encodeListCursor(order: "updated" | "created", record: ChangeRequestRecord): string {
  const t = Date.parse(order === "created" ? record.createdAt : record.updatedAt);
  return Buffer.from(JSON.stringify({ k: order === "created" ? "c" : "u", t, i: record.requestId }), "utf8").toString("base64url");
}

/**
 * The position a list cursor names, or undefined to start from the top: no cursor, one
 * made for the other order, or one this version cannot read (such as the offset cursors
 * of versions before 0.25.0).
 */
export function decodeListCursor(cursor: string | undefined, order: "updated" | "created"): ListKey | undefined {
  if (!cursor) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { k?: unknown; t?: unknown; i?: unknown };
    if (parsed.k !== (order === "created" ? "c" : "u")) return undefined;
    // A time outside what a Date can hold would make the SQL stores throw: start over instead.
    if (typeof parsed.t !== "number" || !Number.isFinite(parsed.t) || Math.abs(parsed.t) > 8.64e15) return undefined;
    if (typeof parsed.i !== "string" || parsed.i.length === 0) return undefined;
    return { t: parsed.t, i: parsed.i };
  } catch {
    return undefined;
  }
}

/** True when a record comes after the position in the list's order. */
export function afterKey(order: "updated" | "created", record: ChangeRequestRecord, key: ListKey): boolean {
  if (order === "created") {
    const t = Date.parse(record.createdAt);
    return t > key.t || (t === key.t && record.requestId > key.i);
  }
  const t = Date.parse(record.updatedAt);
  return t < key.t || (t === key.t && record.requestId > key.i);
}

/** Offset cursors, for lists that are not ordered by a record's time (the changes feed). */
export function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset }), "utf8").toString("base64url");
}

export function decodeCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { o?: unknown };
    return typeof parsed.o === "number" && Number.isInteger(parsed.o) && parsed.o >= 0 ? parsed.o : 0;
  } catch {
    return 0;
  }
}

/** Compares ids by code unit, as SQL databases with a C collation and afterKey do. */
function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** An in-memory store, for tests and demos. Not for production. */
export class MemoryStore implements ChangeRequestStore, ChangeFeedStore {
  readonly persistent = false;
  private readonly records = new Map<string, ChangeRequestRecord>();
  private readonly gaps: Gap[] = [];
  private readonly changes: ChangeRecord[] = [];
  private readonly readers = new Map<string, FeedReader>();

  async appendChange(change: Omit<ChangeRecord, "seq">): Promise<ChangeRecord> {
    const stored: ChangeRecord = { ...structuredClone(change), seq: (this.changes.at(-1)?.seq ?? 0) + 1 };
    this.changes.push(stored);
    return structuredClone(stored);
  }

  async listChanges(afterSeq = 0): Promise<ChangeRecord[]> {
    return this.changes
      .filter((c) => c.seq > afterSeq)
      .reverse()
      .map((c) => structuredClone(c));
  }

  async getReader(principal: string): Promise<FeedReader | null> {
    const found = this.readers.get(principal);
    return found ? { ...found } : null;
  }

  async putReader(reader: FeedReader): Promise<void> {
    this.readers.set(reader.principal, { ...reader });
  }

  async advanceReader(principal: string, seenSeq: number): Promise<void> {
    const found = this.readers.get(principal);
    if (!found) this.readers.set(principal, { principal, seenSeq, muted: false });
    else if (seenSeq > found.seenSeq) found.seenSeq = seenSeq;
  }

  async setReaderMuted(principal: string, muted: boolean, seenSeq: number): Promise<void> {
    const found = this.readers.get(principal);
    if (!found) this.readers.set(principal, { principal, seenSeq, muted });
    else found.muted = muted;
  }

  async insert(record: ChangeRequestRecord): Promise<void> {
    // Check and write with no await in between, so two concurrent inserts with one key
    // cannot both pass the check.
    if (this.records.has(record.requestId)) throw new Error("requestId already exists");
    if (this.findKey(record.principal, record.idempotencyKey)) {
      throw new Error("idempotencyKey already exists for this principal");
    }
    this.records.set(record.requestId, structuredClone(record));
  }

  async insertWithinCap(record: ChangeRequestRecord, since: string, cap: number): Promise<boolean> {
    // No await between the count and the insert, so concurrent submits cannot both pass.
    const t = Date.parse(since);
    let count = 0;
    for (const r of this.records.values()) if (r.principal === record.principal && Date.parse(r.createdAt) >= t) count += 1;
    if (count >= cap) return false;
    await this.insert(record);
    return true;
  }

  async update(record: ChangeRequestRecord, expectedRevision: number): Promise<boolean> {
    const current = this.records.get(record.requestId);
    if (!current) throw new Error("requestId not found");
    if (current.revision !== expectedRevision) return false;
    this.records.set(record.requestId, structuredClone(record));
    return true;
  }

  async get(requestId: string): Promise<ChangeRequestRecord | null> {
    const found = this.records.get(requestId);
    return found ? structuredClone(found) : null;
  }

  async findByIdempotencyKey(principal: string, idempotencyKey: string): Promise<ChangeRequestRecord | null> {
    const found = this.findKey(principal, idempotencyKey);
    return found ? structuredClone(found) : null;
  }

  private findKey(principal: string, idempotencyKey: string): ChangeRequestRecord | undefined {
    for (const r of this.records.values()) {
      if (r.principal === principal && r.idempotencyKey === idempotencyKey) return r;
    }
    return undefined;
  }

  async list(principal: string | null, query: ListQuery): Promise<Page<ChangeRequestRecord>> {
    const since = query.updatedSince ? Date.parse(query.updatedSince) : undefined;
    const order = query.order ?? "updated";
    const key = decodeListCursor(query.cursor, order);
    const matching = [...this.records.values()]
      .filter((r) => principal === null || r.principal === principal)
      .filter((r) => !query.status || query.status.includes(r.status))
      .filter((r) => !query.about || r.about === query.about)
      .filter((r) => since === undefined || Date.parse(r.updatedAt) >= since)
      .filter((r) => key === undefined || afterKey(order, r, key))
      .sort((a, b) =>
        order === "created"
          ? Date.parse(a.createdAt) - Date.parse(b.createdAt) || compareIds(a.requestId, b.requestId)
          : Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || compareIds(a.requestId, b.requestId),
      );
    const limit = Math.min(Math.max(query.limit ?? DEFAULT_PAGE_SIZE, 1), MAX_PAGE_SIZE);
    const items = matching.slice(0, limit).map((r) => structuredClone(r));
    return matching.length > limit ? { items, nextCursor: encodeListCursor(order, items.at(-1)!) } : { items };
  }

  async countSubmittedSince(principal: string, since: string): Promise<number> {
    const t = Date.parse(since);
    return [...this.records.values()].filter((r) => r.principal === principal && Date.parse(r.createdAt) >= t).length;
  }

  async oldestSubmittedSince(principal: string, since: string): Promise<string | null> {
    const t = Date.parse(since);
    const times = [...this.records.values()]
      .filter((r) => r.principal === principal && Date.parse(r.createdAt) >= t)
      .map((r) => r.createdAt)
      .sort((a, b) => Date.parse(a) - Date.parse(b));
    return times[0] ?? null;
  }

  async countUnread(principal: string): Promise<number> {
    return [...this.records.values()].filter((r) => r.principal === principal && r.unread).length;
  }

  async linkDuplicate(record: ChangeRequestRecord, expectedRevision: number, survivorId: string): Promise<LinkResult> {
    // No await below: the checks and the write happen as one step.
    if (record.requestId === survivorId) return "survivor_closed";
    const current = this.records.get(record.requestId);
    const survivor = this.records.get(survivorId);
    if (!current || !survivor) return "not_found";
    if ((CLOSED_TO_MERGES as readonly string[]).includes(survivor.status)) return "survivor_closed";
    if (current.revision !== expectedRevision) return "stale";
    this.records.set(record.requestId, structuredClone(record));
    return "linked";
  }

  async duplicatesOf(ids: string[]): Promise<DuplicateLink[]> {
    const wanted = new Set(ids);
    const found: DuplicateLink[] = [];
    for (const r of this.records.values()) {
      if (r.status === "duplicate" && r.duplicateOf && wanted.has(r.duplicateOf)) {
        found.push({ requestId: r.requestId, principal: r.principal, duplicateOf: r.duplicateOf });
      }
    }
    return found;
  }

  async insertGap(gap: Gap): Promise<void> {
    this.gaps.push({ ...gap });
  }

  async listGaps(principal: string | null, since?: string): Promise<Gap[]> {
    const t = since ? Date.parse(since) : undefined;
    return this.gaps
      .filter((g) => principal === null || g.principal === principal)
      .filter((g) => t === undefined || Date.parse(g.at) >= t)
      .map((g) => ({ ...g }));
  }
}
