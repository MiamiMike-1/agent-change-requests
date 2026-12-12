import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { SupabaseStore, type SupabaseLike, type SupabaseQuery, type SupabaseResult } from "../src/supabase.js";
import { runFeedStoreConformance, runStoreConformance, sampleRecord } from "../src/testing/conformance.js";

const schema = readFileSync(new URL("../migrations/postgres.sql", import.meta.url), "utf8");

type Row = Record<string, unknown>;

/**
 * A stand-in for a Supabase client: it turns the calls SupabaseStore makes into SQL on a
 * real Postgres in the test process. It follows the API's behavior where the store
 * depends on it: failures come back as { error }, range is inclusive, a call returns at
 * most maxRows rows, and times are written with a +00:00 offset.
 */
function fakeSupabase(db: PGlite, maxRows = 1000): SupabaseLike {
  const param = (column: string, n: number) => (column === "record" ? `$${n}::text::jsonb` : `$${n}`);
  const value = (column: string, v: unknown) => (column === "record" ? JSON.stringify(v) : v);
  const out = (row: Row): Row =>
    Object.fromEntries(
      Object.entries(row).map(([k, v]) => [k, v instanceof Date ? v.toISOString().replace("Z", "+00:00") : v]),
    );

  return {
    // Named arguments, as PostgREST passes them.
    async rpc(fn: string, args: Record<string, unknown>): Promise<SupabaseResult> {
      try {
        const names = Object.keys(args);
        const found = await db.query<Row>(
          `select ${fn}(${names.map((k, i) => `${k} => $${i + 1}`).join(", ")}) as result`,
          names.map((k) => args[k]),
        );
        return { data: found.rows[0]?.result ?? null, error: null };
      } catch (error) {
        return { data: null, error: { message: (error as Error).message } };
      }
    },
    from(table: string) {
      const start = (verb: "select" | "insert" | "update" | "upsert", row?: Row, conflict?: string): SupabaseQuery => {
        const where: string[] = [];
        const params: unknown[] = [];
        const orders: string[] = [];
        let columns: string | undefined;
        let head = false;
        let counted = false;
        let from = 0;
        let to: number | undefined;
        const filter = (sql: (n: number) => string, v: unknown) => {
          params.push(v);
          where.push(sql(params.length));
        };

        const run = async (): Promise<SupabaseResult> => {
          try {
            const cond = where.length ? ` where ${where.join(" and ")}` : "";
            if (verb === "select") {
              const total = counted
                ? Number((await db.query<{ n: number }>(`select count(*)::int as n from ${table}${cond}`, params)).rows[0]?.n)
                : null;
              if (head) return { data: null, error: null, count: total };
              const size = Math.min(to === undefined ? maxRows : to - from + 1, maxRows);
              const order = orders.length ? ` order by ${orders.join(", ")}` : "";
              const found = await db.query<Row>(
                `select ${columns ?? "*"} from ${table}${cond}${order} limit ${size} offset ${from}`,
                params,
              );
              return { data: found.rows.map(out), error: null, count: total };
            }
            const keys = Object.keys(row ?? {});
            const values = keys.map((k) => value(k, row?.[k]));
            const returning = columns ? ` returning ${columns}` : "";
            if (verb === "update") {
              const base = params.length;
              const sets = keys.map((k, i) => `${k} = ${param(k, base + i + 1)}`).join(", ");
              const changed = await db.query<Row>(`update ${table} set ${sets}${cond}${returning}`, [...params, ...values]);
              return { data: columns ? changed.rows.map(out) : null, error: null };
            }
            const onConflict =
              verb === "upsert"
                ? ` on conflict (${conflict}) do update set ${keys.map((k) => `${k} = excluded.${k}`).join(", ")}`
                : "";
            const placeholders = keys.map((k, i) => param(k, i + 1)).join(", ");
            const inserted = await db.query<Row>(
              `insert into ${table} (${keys.join(", ")}) values (${placeholders})${onConflict}${returning}`,
              values,
            );
            return { data: columns ? inserted.rows.map(out) : null, error: null };
          } catch (error) {
            return { data: null, error: { message: error instanceof Error ? error.message : String(error) } };
          }
        };

        const query: SupabaseQuery = {
          select(cols, options) {
            columns = cols ?? "*";
            head = options?.head === true;
            counted = options?.count === "exact";
            return query;
          },
          eq: (c, v) => (filter((n) => `${c} = $${n}`, v), query),
          in: (c, vs) => (filter((n) => `${c} = any($${n})`, [...vs]), query),
          gte: (c, v) => (filter((n) => `${c} >= $${n}`, v), query),
          gt: (c, v) => (filter((n) => `${c} > $${n}`, v), query),
          lt: (c, v) => (filter((n) => `${c} < $${n}`, v), query),
          order: (c, options) => (orders.push(`${c} ${options?.ascending === false ? "desc" : "asc"}`), query),
          range: (a, b) => ((from = a), (to = b), query),
          limit: (n) => ((to = from + n - 1), query),
          then: (resolve, reject) => run().then(resolve, reject),
        };
        return query;
      };
      return {
        select: (cols?: string, options?: { count?: "exact"; head?: boolean }) => start("select").select(cols, options),
        insert: (row: Row) => start("insert", row),
        update: (row: Row) => start("update", row),
        upsert: (row: Row, options?: { onConflict?: string }) => start("upsert", row, options?.onConflict),
      };
    },
  };
}

async function makeDb(maxRows?: number) {
  const db = new PGlite();
  await db.exec(schema);
  return { db, store: new SupabaseStore(fakeSupabase(db, maxRows)) };
}

const makeStore = async () => (await makeDb()).store;

runStoreConformance({ describe, it }, makeStore);
runFeedStoreConformance({ describe, it }, makeStore);

describe("SupabaseStore", () => {
  it("reads past the API's row limit for gaps and the changes feed", async () => {
    const { store } = await makeDb(3);
    for (let i = 0; i < 8; i++) {
      await store.insertGap({ principal: "p", target: `t${i}`, reason: "empty_result", at: "2026-01-02T03:04:05.000Z" });
      await store.appendChange({ changeId: `chg_${i}` } as never);
    }
    const gaps = await store.listGaps("p");
    expect(gaps.map((g) => g.target)).toEqual(["t0", "t1", "t2", "t3", "t4", "t5", "t6", "t7"]);
    expect(gaps[0]?.at).toBe("2026-01-02T03:04:05.000Z");
    expect((await store.listChanges()).map((c) => c.seq)).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
    expect((await store.listChanges(6)).map((c) => c.seq)).toEqual([8, 7]);
  });

  it("fills a list page that the API's row limit cut short, and still says there is more", async () => {
    const { store } = await makeDb(3);
    for (let i = 0; i < 9; i += 1) {
      await store.insert(sampleRecord({ requestId: `crq_${i}`, idempotencyKey: `k${i}`, updatedAt: `2026-01-0${i + 1}T00:00:00.000Z` }));
    }
    const first = await store.list("user_a", { limit: 4 });
    expect(first.items.map((r) => r.requestId)).toEqual(["crq_8", "crq_7", "crq_6", "crq_5"]);
    expect(first.nextCursor).toBeDefined();
    const second = await store.list("user_a", { limit: 4, cursor: first.nextCursor });
    expect(second.items.map((r) => r.requestId)).toEqual(["crq_4", "crq_3", "crq_2", "crq_1"]);
    const third = await store.list("user_a", { limit: 4, cursor: second.nextCursor });
    expect(third.items.map((r) => r.requestId)).toEqual(["crq_0"]);
    expect(third.nextCursor).toBeUndefined();
  });

  it("stores records as JSON objects and throws what the API reports", async () => {
    const { db, store } = await makeDb();
    const at = "2026-01-02T03:04:05.000Z";
    const record = {
      requestId: "crq_1",
      principal: "p",
      idempotencyKey: "k",
      status: "received",
      about: "app",
      unread: false,
      revision: 1,
      createdAt: at,
      updatedAt: at,
    } as never;
    await store.insert(record);
    const kinds = (await db.query("select jsonb_typeof(record) as kind from acr_change_requests")).rows;
    expect(kinds).toEqual([{ kind: "object" }]);
    expect(await store.oldestSubmittedSince("p", "2026-01-01T00:00:00.000Z")).toBe(at);
    await expect(store.insert(record)).rejects.toThrow(/insert: .*duplicate key/);
    await store.ping();
  });

  it("reports unhealthy when a changes-feed table is missing", async () => {
    const { db, store } = await makeDb();
    await store.ping();
    await db.exec("drop table acr_change_feed_readers");
    await expect(store.ping()).rejects.toThrow();
  });

  it("refuses something that is not a client", () => {
    expect(() => new SupabaseStore({} as never)).toThrow("SupabaseStore needs a Supabase client.");
  });
});
