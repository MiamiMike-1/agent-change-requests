import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { SqliteStore } from "../src/sqlite.js";
import { runFeedStoreConformance, runStoreConformance, sampleRecord } from "../src/testing/conformance.js";

runStoreConformance({ describe, it }, () => SqliteStore.open(":memory:"));
runFeedStoreConformance({ describe, it }, () => SqliteStore.open(":memory:"));

describe("SqliteStore.insertWithinCap inside the caller's own transaction", () => {
  async function open() {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(":memory:");
    // Only exec and prepare, like node:sqlite in early Node 22, which can't say whether
    // a transaction is open.
    const bare = { exec: db.exec.bind(db), prepare: db.prepare.bind(db) };
    return { db, store: new SqliteStore(bare) };
  }
  const since = "2026-01-01T00:00:00.000Z";

  it("leaves the caller's ROLLBACK in charge", async () => {
    const { db, store } = await open();
    db.exec("BEGIN");
    assert.equal(await store.insertWithinCap(sampleRecord(), since, 5), true);
    assert.equal((await store.get("crq_sample"))?.requestId, "crq_sample");
    db.exec("ROLLBACK");
    assert.equal(await store.get("crq_sample"), null);
    db.close();
  });

  it("keeps the row when the caller commits", async () => {
    const { db, store } = await open();
    db.exec("BEGIN IMMEDIATE");
    assert.equal(await store.insertWithinCap(sampleRecord(), since, 5), true);
    db.exec("COMMIT");
    assert.equal((await store.get("crq_sample"))?.requestId, "crq_sample");
    db.close();
  });

  it("refuses over the cap without ending the caller's transaction", async () => {
    const { db, store } = await open();
    await store.insert(sampleRecord({ requestId: "crq_first", idempotencyKey: "k_first" }));
    db.exec("BEGIN");
    assert.equal(await store.insertWithinCap(sampleRecord(), since, 1), false);
    // The caller's transaction is still open: its own write and COMMIT still work.
    await store.insert(sampleRecord({ requestId: "crq_other", idempotencyKey: "k_other" }));
    db.exec("COMMIT");
    assert.equal(await store.get("crq_sample"), null);
    assert.equal((await store.get("crq_other"))?.requestId, "crq_other");
    db.close();
  });

  it("takes a cap given as text", async () => {
    const { db, store } = await open();
    assert.equal(await store.insertWithinCap(sampleRecord(), since, "1" as unknown as number), true);
    assert.equal(await store.insertWithinCap(sampleRecord({ requestId: "crq_2", idempotencyKey: "k2" }), since, "1" as unknown as number), false);
    db.close();
  });

  it("counts rows that another connection to the same file wrote (one after another)", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "acr-cap-"));
    try {
      const file = join(dir, "cap.db");
      const dbA = new DatabaseSync(file);
      const dbB = new DatabaseSync(file);
      const a = new SqliteStore(dbA);
      const b = new SqliteStore(dbB);
      const answers = [];
      for (let i = 0; i < 6; i++) {
        const store = i % 2 === 0 ? a : b;
        answers.push(await store.insertWithinCap(sampleRecord({ requestId: `crq_f${i}`, idempotencyKey: `kf${i}` }), since, 3));
      }
      assert.deepEqual(answers, [true, true, true, false, false, false]);
      dbA.close();
      dbB.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("SqliteStore on Node 22.5's node:sqlite", () => {
  it("treats a row of nulls as no row", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(":memory:");
    // Node 22.5 returns a row with every column null when nothing matches.
    const nullRows = {
      exec: db.exec.bind(db),
      prepare(sql: string) {
        const statement = db.prepare(sql);
        const columns = [...sql.matchAll(/SELECT (.*?) FROM/gi)][0]?.[1]?.split(",").map((c) => c.trim().split(/\s+/).pop()!) ?? [];
        return {
          run: (...params: unknown[]) => statement.run(...(params as never[])),
          all: (...params: unknown[]) => statement.all(...(params as never[])),
          get: (...params: unknown[]) =>
            statement.get(...(params as never[])) ?? Object.fromEntries(columns.map((c) => [c, null])),
        };
      },
    };
    const store = new SqliteStore(nullRows);
    assert.equal(await store.getReader("nobody"), null);
    assert.equal(await store.get("crq_missing"), null);
    assert.equal(await store.findByIdempotencyKey("user_a", "missing"), null);
    await assert.rejects(store.update(sampleRecord({ requestId: "crq_missing" }), 1), /not found/);
    db.close();
  });
});

describe("SqliteStore on a file from before 0.26.0", () => {
  it("adds the duplicate_of column and fills it in from the records", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE change_requests (
      request_id TEXT PRIMARY KEY, principal TEXT NOT NULL, idempotency_key TEXT NOT NULL, status TEXT NOT NULL,
      about TEXT NOT NULL, unread INTEGER NOT NULL, revision INTEGER NOT NULL, created_ms INTEGER NOT NULL,
      created_at TEXT NOT NULL, updated_ms INTEGER NOT NULL, record TEXT NOT NULL, UNIQUE (principal, idempotency_key))`);
    const old = sampleRecord({ requestId: "crq_old", idempotencyKey: "k_old", principal: "user_old", status: "duplicate", duplicateOf: "crq_s" });
    db.prepare(
      `INSERT INTO change_requests (request_id, principal, idempotency_key, status, about, unread, revision, created_ms, created_at, updated_ms, record)
       VALUES (?, ?, ?, ?, ?, 0, 1, 0, ?, 0, ?)`,
    ).run(old.requestId, old.principal, old.idempotencyKey, old.status, old.about, old.createdAt, JSON.stringify(old));
    // As if a first upgrade stopped after adding the column.
    db.exec("ALTER TABLE change_requests ADD COLUMN duplicate_of TEXT");
    const store = new SqliteStore(db);
    assert.deepEqual(await store.duplicatesOf(["crq_s"]), [{ requestId: "crq_old", principal: "user_old", duplicateOf: "crq_s" }]);
    // Opening it again changes nothing.
    new SqliteStore(db);
    assert.equal((await store.duplicatesOf(["crq_s"])).length, 1);
    db.close();
  });
});
