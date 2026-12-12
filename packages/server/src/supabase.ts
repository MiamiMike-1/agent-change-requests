/**
 * A ChangeRequestStore and ChangeFeedStore that goes through a Supabase client, for the
 * tables in migrations/postgres.sql. Use it where server code reaches the database over
 * the Supabase API with the service role and has no direct Postgres connection, as on
 * managed hosts that give server code a client but not a connection string.
 * With a connection string, PostgresStore does the same job in fewer round trips.
 *
 * Pass a client made with the service role key. The tables have row level security on
 * and no policies, so a client made with the anon or publishable key reads nothing and
 * every write fails.
 */
import { duplicateOf, linkResult, migrationHint } from "./postgres.js";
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

/** What every call resolves to. Supabase reports failures here and does not throw. */
export interface SupabaseResult {
  data: unknown;
  error: { message: string } | null;
  count?: number | null;
}

/** The part of a Supabase query this store uses. */
export interface SupabaseQuery extends PromiseLike<SupabaseResult> {
  select(columns?: string, options?: { count?: "exact"; head?: boolean }): SupabaseQuery;
  eq(column: string, value: unknown): SupabaseQuery;
  in(column: string, values: readonly unknown[]): SupabaseQuery;
  gte(column: string, value: unknown): SupabaseQuery;
  gt(column: string, value: unknown): SupabaseQuery;
  lt(column: string, value: unknown): SupabaseQuery;
  order(column: string, options?: { ascending?: boolean }): SupabaseQuery;
  range(from: number, to: number): SupabaseQuery;
  limit(count: number): SupabaseQuery;
}

export interface SupabaseTable {
  select(columns?: string, options?: { count?: "exact"; head?: boolean }): SupabaseQuery;
  insert(row: Record<string, unknown>): SupabaseQuery;
  update(row: Record<string, unknown>): SupabaseQuery;
  upsert(row: Record<string, unknown>, options?: { onConflict?: string }): SupabaseQuery;
}

/**
 * The part of a Supabase client this store uses: createClient(url, serviceRoleKey) from
 * "@supabase/supabase-js" fits, and so does a PostgrestClient. This package does not
 * depend on either.
 */
export interface SupabaseLike {
  from(table: string): SupabaseTable;
  /** Calls a database function. Needed from 0.26.0, to merge duplicates (acr_link_duplicate). */
  rpc?(fn: string, args: Record<string, unknown>): PromiseLike<SupabaseResult>;
}

/** How many rows to ask for per call. A project can allow fewer, or more. */
const API_PAGE = 1000;

function iso(value: string): string {
  if (Number.isNaN(Date.parse(value))) throw new Error(`Not an ISO 8601 time: ${value}`);
  return value;
}

/** A row written by another store through a driver that double-encoded JSON holds a string. */
function parse<T>(value: unknown): T {
  let parsed = value;
  for (let i = 0; i < 2 && typeof parsed === "string"; i++) parsed = JSON.parse(parsed);
  return parsed as T;
}

async function rows(query: SupabaseQuery, what: string): Promise<Record<string, unknown>[]> {
  const { data, error } = await query;
  if (error) throw new Error(`${what}: ${error.message}`);
  return (Array.isArray(data) ? data : []) as Record<string, unknown>[];
}

async function count(query: SupabaseQuery, what: string): Promise<number> {
  const result = await query;
  if (result.error) throw new Error(`${what}: ${result.error.message}`);
  return Number(result.count ?? 0);
}

/**
 * Reads every row of a query the API would otherwise cut off at its row limit. Each call
 * also asks for the total, so one call is enough whenever everything fits in it, and the
 * loop does not need to know what the project's limit is.
 */
async function all(page: (from: number, to: number) => SupabaseQuery, what: string): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (;;) {
    const result = await page(out.length, out.length + API_PAGE - 1);
    if (result.error) throw new Error(`${what}: ${result.error.message}`);
    const batch = (Array.isArray(result.data) ? result.data : []) as Record<string, unknown>[];
    out.push(...batch);
    if (batch.length === 0 || out.length >= Number(result.count ?? 0)) return out;
  }
}

export class SupabaseStore implements ChangeRequestStore, ChangeFeedStore {
  private readonly client: SupabaseLike;

  /**
   * The parameter is typed loosely on purpose: a client made with generated database
   * types has query types too deep to compare with SupabaseLike, though it fits at run time.
   */
  constructor(client: { from(table: string): unknown }) {
    if (!client || typeof client.from !== "function") throw new Error("SupabaseStore needs a Supabase client.");
    this.client = client as SupabaseLike;
  }

  async insert(record: ChangeRequestRecord): Promise<void> {
    await rows(
      this.client.from("acr_change_requests").insert({
        request_id: record.requestId,
        principal: record.principal,
        idempotency_key: record.idempotencyKey,
        status: record.status,
        about: record.about,
        unread: record.unread,
        revision: record.revision,
        created_at: iso(record.createdAt),
        updated_at: iso(record.updatedAt),
        record,
        duplicate_of: duplicateOf(record),
      }),
      "insert",
    ).catch(migrationHint);
  }

  async update(record: ChangeRequestRecord, expectedRevision: number): Promise<boolean> {
    const changed = await rows(
      this.client
        .from("acr_change_requests")
        .update({
          status: record.status,
          about: record.about,
          unread: record.unread,
          revision: record.revision,
          updated_at: iso(record.updatedAt),
          record,
          duplicate_of: duplicateOf(record),
        })
        .eq("request_id", record.requestId)
        .eq("revision", expectedRevision)
        .select("request_id"),
      "update",
    ).catch(migrationHint);
    if (changed.length === 1) return true;
    const exists = await rows(
      this.client.from("acr_change_requests").select("request_id").eq("request_id", record.requestId).limit(1),
      "update",
    );
    if (exists.length === 0) throw new Error("requestId not found");
    return false;
  }

  async get(requestId: string): Promise<ChangeRequestRecord | null> {
    const found = await rows(
      this.client.from("acr_change_requests").select("record").eq("request_id", requestId).limit(1),
      "get",
    );
    return found[0] ? parse<ChangeRequestRecord>(found[0].record) : null;
  }

  async findByIdempotencyKey(principal: string, idempotencyKey: string): Promise<ChangeRequestRecord | null> {
    const found = await rows(
      this.client
        .from("acr_change_requests")
        .select("record")
        .eq("principal", principal)
        .eq("idempotency_key", idempotencyKey)
        .limit(1),
      "findByIdempotencyKey",
    );
    return found[0] ? parse<ChangeRequestRecord>(found[0].record) : null;
  }

  async list(principal: string | null, query: ListQuery): Promise<Page<ChangeRequestRecord>> {
    if (query.status && query.status.length === 0) return { items: [] };
    const order = query.order ?? "updated";
    const column = order === "created" ? "created_at" : "updated_at";
    const ascending = order === "created";
    const base = () => {
      let q = this.client.from("acr_change_requests").select("record");
      if (principal !== null) q = q.eq("principal", principal);
      if (query.status) q = q.in("status", query.status);
      if (query.about) q = q.eq("about", query.about);
      if (query.updatedSince) q = q.gte("updated_at", iso(query.updatedSince));
      return q;
    };
    const limit = Math.min(Math.max(query.limit ?? DEFAULT_PAGE_SIZE, 1), MAX_PAGE_SIZE);
    // One row more than the page, to know whether there is a next one.
    const want = limit + 1;
    const found: ChangeRequestRecord[] = [];
    let key = decodeListCursor(query.cursor, order);
    // The API may answer with fewer rows than asked for (its row limit). Rather than count,
    // keep reading from the last row read until the page is full or an answer is empty, so
    // a row that changes between reads is neither skipped nor read twice.
    while (found.length < want) {
      const n = want - found.length;
      const sorted = (q: SupabaseQuery) => q.order(column, { ascending }).order("request_id", { ascending: true });
      let batch: Record<string, unknown>[];
      if (!key) {
        batch = await rows(sorted(base()).range(0, n - 1), "list");
      } else {
        // The API has no OR across columns here, so the rows after the position are read
        // in two steps: those at the position's time with a later requestId, and only once
        // there are none left (an answer may be cut short), those past that time.
        const t = new Date(key.t).toISOString();
        batch = await rows(base().eq(column, t).gt("request_id", key.i).order("request_id", { ascending: true }).range(0, n - 1), "list");
        if (batch.length === 0) {
          const rest = ascending ? base().gt(column, t) : base().lt(column, t);
          batch = await rows(sorted(rest).range(0, n - 1), "list");
        }
      }
      if (batch.length === 0) break;
      const records = batch.map((r) => parse<ChangeRequestRecord>(r.record));
      found.push(...records);
      const last = records.at(-1)!;
      key = { t: Date.parse(order === "created" ? last.createdAt : last.updatedAt), i: last.requestId };
    }
    const items = found.slice(0, limit);
    return found.length > limit ? { items, nextCursor: encodeListCursor(order, items.at(-1)!) } : { items };
  }


  async countSubmittedSince(principal: string, since: string): Promise<number> {
    return count(
      this.client
        .from("acr_change_requests")
        .select("request_id", { count: "exact", head: true })
        .eq("principal", principal)
        .gte("created_at", iso(since)),
      "countSubmittedSince",
    );
  }

  async oldestSubmittedSince(principal: string, since: string): Promise<string | null> {
    const found = await rows(
      this.client
        .from("acr_change_requests")
        .select("record")
        .eq("principal", principal)
        .gte("created_at", iso(since))
        .order("created_at", { ascending: true })
        .limit(1),
      "oldestSubmittedSince",
    );
    return found[0] ? parse<ChangeRequestRecord>(found[0].record).createdAt : null;
  }

  async countUnread(principal: string): Promise<number> {
    return count(
      this.client
        .from("acr_change_requests")
        .select("request_id", { count: "exact", head: true })
        .eq("principal", principal)
        .eq("unread", true),
      "countUnread",
    );
  }

  async insertGap(gap: Gap): Promise<void> {
    await rows(
      this.client.from("acr_gaps").insert({ principal: gap.principal, target: gap.target, reason: gap.reason, at: iso(gap.at) }),
      "insertGap",
    );
  }

  async listGaps(principal: string | null, since?: string): Promise<Gap[]> {
    const found = await all((from, to) => {
      let q = this.client.from("acr_gaps").select("principal,target,reason,at", { count: "exact" });
      if (principal !== null) q = q.eq("principal", principal);
      if (since) q = q.gte("at", iso(since));
      return q.order("id", { ascending: true }).range(from, to);
    }, "listGaps");
    return found.map((g) => ({
      principal: String(g.principal),
      target: String(g.target),
      reason: String(g.reason),
      // The API writes times with an offset (+00:00). The rest of the package uses Z.
      at: new Date(String(g.at)).toISOString(),
    }));
  }

  /** Calls acr_link_duplicate() from migrations/postgres.sql through rpc(), which locks both rows. */
  async linkDuplicate(record: ChangeRequestRecord, expectedRevision: number, survivorId: string): Promise<LinkResult> {
    if (typeof this.client.rpc !== "function") {
      throw new Error("SupabaseStore needs a client with rpc() to merge duplicates (server 0.26.0).");
    }
    const { data, error } = await this.client.rpc("acr_link_duplicate", {
      p_request_id: record.requestId,
      p_expected_revision: expectedRevision,
      p_survivor_id: survivorId,
      p_revision: record.revision,
      p_unread: record.unread,
      p_updated_at: iso(record.updatedAt),
      p_about: record.about,
      p_record: JSON.stringify(record),
    });
    if (error) migrationHint(new Error(`linkDuplicate: ${error.message}`));
    return linkResult(data);
  }

  async duplicatesOf(ids: string[]): Promise<DuplicateLink[]> {
    if (ids.length === 0) return [];
    const found = await all(
      (from, to) =>
        this.client
          .from("acr_change_requests")
          .select("request_id,principal,duplicate_of", { count: "exact" })
          .eq("status", "duplicate")
          .in("duplicate_of", ids)
          .order("request_id", { ascending: true })
          .range(from, to),
      "duplicatesOf",
    ).catch(migrationHint);
    return found.map((r) => ({ requestId: String(r.request_id), principal: String(r.principal), duplicateOf: String(r.duplicate_of) }));
  }

  async ping(): Promise<void> {
    // The 0.26.0 function, called on ids that cannot exist so it reads and writes nothing.
    if (typeof this.client.rpc !== "function") throw new Error("SupabaseStore needs a client with rpc() (server 0.26.0).");
    const probe = await this.client.rpc("acr_link_duplicate", {
      p_request_id: "",
      p_expected_revision: 0,
      p_survivor_id: "",
      p_revision: 0,
      p_unread: false,
      p_updated_at: new Date(0).toISOString(),
      p_about: "app",
      p_record: "{}",
    });
    if (probe.error) migrationHint(new Error(`acr_link_duplicate: ${probe.error.message}`));
    // head asks for no rows, only whether each table can be read. Every table the store
    // uses is checked, so a deployment missing the later feed tables, or the grants on
    // them, is reported unhealthy instead of failing on the first submit.
    const tables: [string, string][] = [
      ["acr_change_requests", "request_id,duplicate_of"],
      ["acr_gaps", "principal"],
      ["acr_change_feed", "seq"],
      ["acr_change_feed_readers", "principal"],
    ];
    await Promise.all(
      tables.map(([table, column]) =>
        count(this.client.from(table).select(column, { count: "exact", head: true }).limit(1), `ping ${table}`),
      ),
    );
  }

  async appendChange(change: Omit<ChangeRecord, "seq">): Promise<ChangeRecord> {
    const stored = await rows(
      this.client.from("acr_change_feed").insert({ change_id: change.changeId, record: change }).select("seq"),
      "appendChange",
    );
    return { ...change, seq: Number(stored[0]?.seq) };
  }

  async listChanges(afterSeq = 0): Promise<ChangeRecord[]> {
    const found = await all(
      (from, to) =>
        this.client.from("acr_change_feed").select("seq,record", { count: "exact" }).gt("seq", afterSeq).order("seq", { ascending: false }).range(from, to),
      "listChanges",
    );
    return found.map((r) => ({ ...parse<Omit<ChangeRecord, "seq">>(r.record), seq: Number(r.seq) }));
  }

  async getReader(principal: string): Promise<FeedReader | null> {
    const found = await rows(
      this.client.from("acr_change_feed_readers").select("principal,seen_seq,muted").eq("principal", principal).limit(1),
      "getReader",
    );
    const row = found[0];
    return row ? { principal: String(row.principal), seenSeq: Number(row.seen_seq), muted: row.muted === true } : null;
  }

  async putReader(reader: FeedReader): Promise<void> {
    await rows(
      this.client
        .from("acr_change_feed_readers")
        .upsert({ principal: reader.principal, seen_seq: reader.seenSeq, muted: reader.muted }, { onConflict: "principal" }),
      "putReader",
    );
  }

  /** Creates the reader row when missing. A row another call created first is kept. */
  private async ensureReader(principal: string, seenSeq: number, muted: boolean, what: string): Promise<void> {
    if (await this.getReader(principal)) return;
    const { error } = await this.client.from("acr_change_feed_readers").insert({ principal, seen_seq: seenSeq, muted });
    if (error && !(await this.getReader(principal))) throw new Error(`${what}: ${error.message}`);
  }

  async advanceReader(principal: string, seenSeq: number): Promise<void> {
    await this.ensureReader(principal, seenSeq, false, "advanceReader");
    // One conditional update: it moves the row forward only, and leaves muted alone.
    await rows(
      this.client.from("acr_change_feed_readers").update({ seen_seq: seenSeq }).eq("principal", principal).lt("seen_seq", seenSeq),
      "advanceReader",
    );
  }

  async setReaderMuted(principal: string, muted: boolean, seenSeq: number): Promise<void> {
    await this.ensureReader(principal, seenSeq, muted, "setReaderMuted");
    await rows(this.client.from("acr_change_feed_readers").update({ muted }).eq("principal", principal), "setReaderMuted");
  }
}
