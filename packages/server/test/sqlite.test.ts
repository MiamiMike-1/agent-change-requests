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
    return { db, store: new SqliteStore(db) };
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

  it("counts rows that another connection to the same file wrote", async () => {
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
