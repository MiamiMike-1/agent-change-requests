/**
 * A ChangeRequestStore and ChangeFeedStore on Postgres (Supabase included), for the
 * tables in migrations/postgres.sql. It is driver-agnostic: pass a function that runs
 * one parameterized query and returns its rows.
 */
import {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  decodeListCursor,
  encodeListCursor,
  type ChangeFeedStore,
  type ChangeRequestStore,
  type DuplicateLink,
  type LinkResult,
} from "./store.js";
import type { ChangeRecord, ChangeRequestRecord, FeedReader, Gap, ListQuery, Page } from "./types.js";

/**
 * Runs one query with $1-style parameters and returns its rows.
 * With node-postgres: (text, params) => pool.query(text, params).then((r) => r.rows).
 * With postgres.js: (text, params) => sql.unsafe(text, params).
 */
export type PgQuery = (text: string, params: unknown[]) => Promise<Record<string, unknown>[]>;

function iso(value: string): string {
  if (Number.isNaN(Date.parse(value))) throw new Error(`Not an ISO 8601 time: ${value}`);
  return value;
}

/**
 * Records are written as $n::text::jsonb. With a bare ::jsonb some drivers, postgres.js
 * among them, see a jsonb parameter and encode the JSON text a second time, which stores
 * a quoted string that SQL cannot look inside.
 *
 * Drivers return jsonb parsed or as text, depending on their type settings.
 */
function parse<T>(value: unknown): T {
  let parsed = value;
  // Twice at most: a row written before records were sent as text can hold a quoted string.
  for (let i = 0; i < 2 && typeof parsed === "string"; i++) parsed = JSON.parse(parsed);
  return parsed as T;
}

/** The duplicate_of column: set only on a request marked duplicate. */
export function duplicateOf(record: ChangeRequestRecord): string | null {
  return record.status === "duplicate" && record.duplicateOf ? record.duplicateOf : null;
}

/** What acr_link_duplicate() returned; anything else is an error. */
export function linkResult(value: unknown): LinkResult {
  if (value === "linked" || value === "stale" || value === "survivor_closed" || value === "not_found") return value;
  throw new Error(`acr_link_duplicate returned ${JSON.stringify(value)}.`);
}

/**
 * Rethrows an error from a database that has not had the 0.26.0 part of
 * migrations/postgres.sql, with what to do about it.
 */
export function migrationHint(error: unknown): never {
  const text = String((error as { message?: unknown })?.message ?? error);
  if (/duplicate_of|acr_link_duplicate/.test(text)) {
    throw new Error(`Run migrations/postgres.sql again: server 0.26.0 needs its duplicate_of column and acr_link_duplicate function. (${text})`, {
      cause: error,
    });
  }
  throw error;
}

export class PostgresStore implements ChangeRequestStore, ChangeFeedStore {
  private readonly query: PgQuery;

  constructor(query: PgQuery) {
    if (typeof query !== "function") throw new Error("PostgresStore needs a query function.");
    this.query = query;
  }

  async insert(record: ChangeRequestRecord): Promise<void> {
    await this.query(
      `insert into acr_change_requests
         (request_id, principal, idempotency_key, status, about, unread, revision, created_at, updated_at, record, duplicate_of)
       values ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9::timestamptz, $10::text::jsonb, $11)`,
      [
        record.requestId,
        record.principal,
        record.idempotencyKey,
        record.status,
        record.about,
        record.unread,
        record.revision,
        iso(record.createdAt),
        iso(record.updatedAt),
        JSON.stringify(record),
        duplicateOf(record),
      ],
    ).catch(migrationHint);
  }

  async update(record: ChangeRequestRecord, expectedRevision: number): Promise<boolean> {
    const changed = await this.query(
      `update acr_change_requests
          set status = $1, about = $2, unread = $3, revision = $4, updated_at = $5::timestamptz, record = $6::text::jsonb,
              duplicate_of = $9
        where request_id = $7 and revision = $8
        returning request_id`,
      [
        record.status,
        record.about,
        record.unread,
        record.revision,
        iso(record.updatedAt),
        JSON.stringify(record),
        record.requestId,
        expectedRevision,
        duplicateOf(record),
      ],
    ).catch(migrationHint);
    if (changed.length === 1) return true;
    const exists = await this.query("select 1 as found from acr_change_requests where request_id = $1", [record.requestId]);
    if (exists.length === 0) throw new Error("requestId not found");
    return false;
  }

  async get(requestId: string): Promise<ChangeRequestRecord | null> {
    const rows = await this.query("select record from acr_change_requests where request_id = $1", [requestId]);
    return rows[0] ? parse<ChangeRequestRecord>(rows[0].record) : null;
  }

  async findByIdempotencyKey(principal: string, idempotencyKey: string): Promise<ChangeRequestRecord | null> {
    const rows = await this.query(
      "select record from acr_change_requests where principal = $1 and idempotency_key = $2",
      [principal, idempotencyKey],
    );
    return rows[0] ? parse<ChangeRequestRecord>(rows[0].record) : null;
  }

  async list(principal: string | null, query: ListQuery): Promise<Page<ChangeRequestRecord>> {
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (clause: (n: number) => string, value: unknown) => {
      params.push(value);
      where.push(clause(params.length));
    };
    if (principal !== null) add((n) => `principal = $${n}`, principal);
    if (query.status) {
      if (query.status.length === 0) return { items: [] };
      // One placeholder per status: drivers disagree on how to send an array parameter.
      const first = params.length + 1;
      params.push(...query.status);
      where.push(`status in (${query.status.map((_, i) => `$${first + i}`).join(", ")})`);
    }
    if (query.about) add((n) => `about = $${n}`, query.about);
    if (query.updatedSince) add((n) => `updated_at >= $${n}::timestamptz`, iso(query.updatedSince));
    const order = query.order ?? "updated";
    const key = decodeListCursor(query.cursor, order);
    const column = order === "created" ? "created_at" : "updated_at";
    if (key) {
      params.push(new Date(key.t).toISOString(), key.i);
      const t = `$${params.length - 1}::timestamptz`;
      where.push(`(${column} ${order === "created" ? ">" : "<"} ${t} or (${column} = ${t} and request_id > $${params.length}))`);
    }
    const limit = Math.min(Math.max(query.limit ?? DEFAULT_PAGE_SIZE, 1), MAX_PAGE_SIZE);
    params.push(limit + 1);
    const rows = await this.query(
      `select record from acr_change_requests
        ${where.length ? `where ${where.join(" and ")}` : ""}
        order by ${column} ${order === "created" ? "asc" : "desc"}, request_id asc
        limit $${params.length}`,
      params,
    );
    const items = rows.slice(0, limit).map((r) => parse<ChangeRequestRecord>(r.record));
    return rows.length > limit ? { items, nextCursor: encodeListCursor(order, items.at(-1)!) } : { items };
  }

  async countSubmittedSince(principal: string, since: string): Promise<number> {
    const rows = await this.query(
      "select count(*)::int as n from acr_change_requests where principal = $1 and created_at >= $2::timestamptz",
      [principal, iso(since)],
    );
    return Number(rows[0]?.n ?? 0);
  }

  async oldestSubmittedSince(principal: string, since: string): Promise<string | null> {
    const rows = await this.query(
      `select record->>'createdAt' as created_at from acr_change_requests
        where principal = $1 and created_at >= $2::timestamptz
        order by created_at asc limit 1`,
      [principal, iso(since)],
    );
    return rows[0] ? String(rows[0].created_at) : null;
  }

  async countUnread(principal: string): Promise<number> {
    const rows = await this.query(
      "select count(*)::int as n from acr_change_requests where principal = $1 and unread",
      [principal],
    );
    return Number(rows[0]?.n ?? 0);
  }

  async insertGap(gap: Gap): Promise<void> {
    await this.query("insert into acr_gaps (principal, target, reason, at) values ($1, $2, $3, $4::timestamptz)", [
      gap.principal,
      gap.target,
      gap.reason,
      iso(gap.at),
    ]);
  }

  async listGaps(principal: string | null, since?: string): Promise<Gap[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (principal !== null) {
      params.push(principal);
      where.push(`principal = $${params.length}`);
    }
    if (since) {
      params.push(iso(since));
      where.push(`at >= $${params.length}::timestamptz`);
    }
    const rows = await this.query(
      `select principal, target, reason,
              to_char(at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at
         from acr_gaps
        ${where.length ? `where ${where.join(" and ")}` : ""}
        order by id asc`,
      params,
    );
    return rows.map((g) => ({
      principal: String(g.principal),
      target: String(g.target),
      reason: String(g.reason),
      at: String(g.at),
    }));
  }

  /** Calls acr_link_duplicate() from migrations/postgres.sql, which locks both rows. */
  async linkDuplicate(record: ChangeRequestRecord, expectedRevision: number, survivorId: string): Promise<LinkResult> {
    const rows = await this.query(
      "select acr_link_duplicate($1, $2, $3, $4, $5, $6::timestamptz, $7, $8) as result",
      [record.requestId, expectedRevision, survivorId, record.revision, record.unread, iso(record.updatedAt), record.about, JSON.stringify(record)],
    ).catch(migrationHint);
    return linkResult(rows[0]?.result);
  }

  async duplicatesOf(ids: string[]): Promise<DuplicateLink[]> {
    if (ids.length === 0) return [];
    const rows = await this.query(
      `select request_id, principal, duplicate_of from acr_change_requests
        where status = 'duplicate' and duplicate_of in (${ids.map((_, i) => `$${i + 1}`).join(", ")})`,
      ids,
    ).catch(migrationHint);
    return rows.map((r) => ({ requestId: String(r.request_id), principal: String(r.principal), duplicateOf: String(r.duplicate_of) }));
  }

  async ping(): Promise<void> {
    // Every table the store uses, so missing feed tables or grants show up in health.
    for (const table of ["acr_change_requests", "acr_gaps", "acr_change_feed", "acr_change_feed_readers"]) {
      await this.query(`select 1 as ok from ${table} limit 0`, []);
    }
    // And the 0.26.0 part of the migration: the column, and the function, called on ids
    // that cannot exist so it reads and writes nothing.
    await this.query("select duplicate_of from acr_change_requests limit 0", []).catch(migrationHint);
    await this.query("select acr_link_duplicate('', 0, '', 0, false, now(), 'app', '{}') as result", []).catch(migrationHint);
  }

  async appendChange(change: Omit<ChangeRecord, "seq">): Promise<ChangeRecord> {
    const rows = await this.query(
      "insert into acr_change_feed (change_id, record) values ($1, $2::text::jsonb) returning seq",
      [change.changeId, JSON.stringify(change)],
    );
    return { ...change, seq: Number(rows[0]?.seq) };
  }

  async listChanges(afterSeq = 0): Promise<ChangeRecord[]> {
    const rows = await this.query("select seq, record from acr_change_feed where seq > $1 order by seq desc", [afterSeq]);
    return rows.map((r) => ({ ...parse<Omit<ChangeRecord, "seq">>(r.record), seq: Number(r.seq) }));
  }

  async getReader(principal: string): Promise<FeedReader | null> {
    const rows = await this.query(
      "select principal, seen_seq, muted from acr_change_feed_readers where principal = $1",
      [principal],
    );
    const row = rows[0];
    return row ? { principal: String(row.principal), seenSeq: Number(row.seen_seq), muted: row.muted === true } : null;
  }

  async putReader(reader: FeedReader): Promise<void> {
    await this.query(
      `insert into acr_change_feed_readers (principal, seen_seq, muted) values ($1, $2, $3)
       on conflict (principal) do update set seen_seq = excluded.seen_seq, muted = excluded.muted`,
      [reader.principal, reader.seenSeq, reader.muted],
    );
  }

  async advanceReader(principal: string, seenSeq: number): Promise<void> {
    await this.query(
      `insert into acr_change_feed_readers (principal, seen_seq, muted) values ($1, $2, false)
       on conflict (principal) do update set seen_seq = greatest(acr_change_feed_readers.seen_seq, excluded.seen_seq)`,
      [principal, seenSeq],
    );
  }

  async setReaderMuted(principal: string, muted: boolean, seenSeq: number): Promise<void> {
    await this.query(
      `insert into acr_change_feed_readers (principal, seen_seq, muted) values ($1, $2, $3)
       on conflict (principal) do update set muted = excluded.muted`,
      [principal, seenSeq, muted],
    );
  }
}
