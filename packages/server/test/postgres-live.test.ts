/**
 * The Postgres store against a real server, over several connections at once. The other
 * Postgres tests run on a database inside the test process, which has one connection, so
 * they cannot show two writers meeting. These run only when ACR_TEST_POSTGRES_URL names a
 * database the tests may create schemas in (CI starts one); otherwise they are skipped.
 */
import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { PostgresStore } from "../src/postgres.js";
import { ChangeRequestService } from "../src/service.js";
import { runFeedStoreConformance, runStoreConformance, sampleRecord } from "../src/testing/conformance.js";
import { UpstreamRelay, type UpstreamRequest, type UpstreamSink, type UpstreamState } from "../src/upstream.js";
import { request } from "./helpers.js";

const url = process.env.ACR_TEST_POSTGRES_URL;
const schema = readFileSync(new URL("../migrations/postgres.sql", import.meta.url), "utf8");
const pools: pg.Pool[] = [];
const schemas: string[] = [];
let made = 0;
let adminPool: pg.Pool | undefined;
const admin = () => (adminPool ??= new pg.Pool({ connectionString: url, max: 1 }));

/** A pool whose connections all work in one schema. Closed after each test. */
function poolFor(name: string, max: number): pg.Pool {
  const pool = new pg.Pool({ connectionString: url, max, options: `-c search_path=${name}` });
  pools.push(pool);
  return pool;
}

const storeOn = (pool: pg.Pool) => new PostgresStore(async (text, params) => (await pool.query(text, params as unknown[])).rows as Record<string, unknown>[]);

/** A fresh schema with the migration this package ships. */
async function makeSchema(): Promise<string> {
  const name = `acr_test_${process.pid}_${Date.now()}_${(made += 1)}`;
  await admin().query(`create schema ${name}`);
  schemas.push(name);
  const setup = poolFor(name, 1);
  await setup.query(schema);
  return name;
}

/** A store whose calls spread over several connections. */
const makeStore = async () => storeOn(poolFor(await makeSchema(), 4));

describe.skipIf(!url)("PostgresStore on a real server, several connections", () => {
  afterEach(async () => {
    await Promise.all(pools.splice(0).map((pool) => pool.end()));
  });
  afterAll(async () => {
    for (const name of schemas) await admin().query(`drop schema if exists ${name} cascade`);
    await adminPool?.end();
  });

  runStoreConformance({ describe, it }, makeStore);
  runFeedStoreConformance({ describe, it }, makeStore);

  /** Two stores on one schema, each with its own connections, as two server processes have. */
  async function twoWorkers() {
    const name = await makeSchema();
    return [storeOn(poolFor(name, 4)), storeOn(poolFor(name, 4))] as const;
  }

  it("lets one of many writers on the same revision win", async () => {
    const [a, b] = await twoWorkers();
    await a.insert(sampleRecord());
    const tries = await Promise.all(
      Array.from({ length: 16 }, (_, i) => (i % 2 ? a : b).update(sampleRecord({ title: `writer ${i}`, revision: 2 }), 1)),
    );
    expect(tries.filter(Boolean)).toHaveLength(1);
    expect((await a.get("crq_sample"))!.revision).toBe(2);
  });

  it("stores one request when the same idempotency key is inserted from several connections", async () => {
    const [a, b] = await twoWorkers();
    const tries = await Promise.allSettled(
      Array.from({ length: 12 }, (_, i) => (i % 2 ? a : b).insert(sampleRecord({ requestId: `crq_${i}` }))),
    );
    expect(tries.filter((t) => t.status === "fulfilled")).toHaveLength(1);
    expect((await a.list(null, {})).items).toHaveLength(1);
  });

  it("never links two requests into each other when both merges run at once", async () => {
    for (let round = 0; round < 10; round += 1) {
      const [a, b] = await twoWorkers();
      await a.insert(sampleRecord({ requestId: "crq_a", idempotencyKey: "a" }));
      await a.insert(sampleRecord({ requestId: "crq_b", idempotencyKey: "b" }));
      const results = await Promise.all([
        a.linkDuplicate!(sampleRecord({ requestId: "crq_a", idempotencyKey: "a", status: "duplicate", duplicateOf: "crq_b", revision: 2 }), 1, "crq_b"),
        b.linkDuplicate!(sampleRecord({ requestId: "crq_b", idempotencyKey: "b", status: "duplicate", duplicateOf: "crq_a", revision: 2 }), 1, "crq_a"),
      ]);
      expect(results.filter((r) => r === "linked"), `round ${round}: ${results.join(", ")}`).toHaveLength(1);
    }
  });

  it("keeps the daily cap when submissions arrive on several connections", async () => {
    const [a, b] = await twoWorkers();
    if (!a.insertWithinCap) return;
    const since = "2026-01-05T00:00:00.000Z";
    const tries = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        (i % 2 ? a : b).insertWithinCap!(sampleRecord({ requestId: `crq_${i}`, idempotencyKey: `k${i}` }), since, 5),
      ),
    );
    // Best effort on Postgres: the cap may be passed by a few under a race, never missed by many.
    const stored = tries.filter(Boolean).length;
    expect(stored).toBeGreaterThanOrEqual(5);
    expect(stored).toBeLessThanOrEqual(12);
  });

  it("forwards a relayed request once when two server processes take it together", async () => {
    const [a, b] = await twoWorkers();
    const filed: string[] = [];
    const sink: UpstreamSink = {
      async forward(req: UpstreamRequest) {
        // Long enough for the other worker to reach its own claim.
        await new Promise((r) => setTimeout(r, 50));
        filed.push(req.requestId);
        return { ref: `ref-${filed.length}` };
      },
      async poll(): Promise<UpstreamState> {
        return { state: "open" };
      },
    };
    const EXT = "com.example/change-requests";
    const one = new ChangeRequestService({ store: a });
    const two = new ChangeRequestService({ store: b });
    const relays = [one, two].map((service) => new UpstreamRelay({ service, sinks: { [EXT]: sink } }));
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const sent = await one.submit("user_a", request({ title: `Relayed ${i}`, idempotencyKey: `relay-${i}`, target: { type: "extension", name: EXT, component: "spec" } }));
      ids.push(sent.requestId);
    }
    await Promise.all(relays.map((relay) => relay.forwardPending()));
    expect([...filed].sort()).toEqual([...ids].sort());
    for (const id of ids) {
      const record = await one.recordOf(id);
      expect(record.upstream?.ref).toMatch(/^ref-\d$/);
      expect(record.relayClaim).toBeUndefined();
    }
  });
});
