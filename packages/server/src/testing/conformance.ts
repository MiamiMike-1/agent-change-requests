/**
 * A conformance suite for ChangeRequestStore implementations. Run it from your own
 * test runner against a fresh store for each test:
 *
 *   import { describe, it } from "vitest";
 *   import { runStoreConformance } from "@agent-change-requests/server/testing";
 *   runStoreConformance({ describe, it }, () => new MyStore(freshDb()));
 *
 * A store that also keeps the changes feed runs runFeedStoreConformance the same way.
 */
import assert from "node:assert/strict";
import { checkHealth } from "../health.js";
import type { ChangeFeedStore, ChangeRequestStore } from "../store.js";
import type { ChangeRequestRecord } from "../types.js";

export interface TestApi {
  describe: (name: string, fn: () => void) => void;
  it: (name: string, fn: () => Promise<void>) => void;
}

export function sampleRecord(overrides: Partial<ChangeRequestRecord> = {}): ChangeRequestRecord {
  const at = overrides.createdAt ?? "2026-01-05T12:00:00.000Z";
  return {
    requestId: "crq_sample",
    principal: "user_a",
    idempotencyKey: "key-1",
    kind: "missing_capability",
    title: "Example request",
    description: "An example.",
    origin: "agent",
    about: "app",
    status: "received",
    demandFrom: [overrides.principal ?? "user_a"],
    confirmations: [],
    stages: { requested: at },
    approximate: [],
    unread: false,
    pickedUp: false,
    firstResult: {
      requestId: overrides.requestId ?? "crq_sample",
      status: "received",
      duplicateOf: null,
      demand: 1,
    },
    revision: 1,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

export function runStoreConformance(t: TestApi, makeStore: () => ChangeRequestStore | Promise<ChangeRequestStore>): void {
  t.describe("ChangeRequestStore conformance", () => {
    t.it("round-trips a record unchanged", async () => {
      const store = await makeStore();
      const record = sampleRecord({
        target: { type: "tool", name: "list_things" },
        acceptanceTests: [{ call: { method: "tools/call", params: { name: "list_things" } } }],
        approximate: ["approved"],
      });
      await store.insert(record);
      assert.deepEqual(await store.get(record.requestId), record);
    });

    t.it("returns null for an unknown id", async () => {
      const store = await makeStore();
      assert.equal(await store.get("crq_missing"), null);
    });

    t.it("refuses a second record with the same principal and idempotency key", async () => {
      const store = await makeStore();
      await store.insert(sampleRecord());
      await assert.rejects(store.insert(sampleRecord({ requestId: "crq_other" })));
      // Another principal may reuse the key.
      await store.insert(sampleRecord({ requestId: "crq_b", principal: "user_b" }));
      assert.equal((await store.findByIdempotencyKey("user_b", "key-1"))?.requestId, "crq_b");
    });

    t.it("lets only one of two concurrent inserts with one key through", async () => {
      const store = await makeStore();
      const results = await Promise.allSettled([
        store.insert(sampleRecord({ requestId: "crq_one" })),
        store.insert(sampleRecord({ requestId: "crq_two" })),
      ]);
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    });

    t.it("checks the cap and inserts in one step, when the store offers it", async () => {
      const store = await makeStore();
      if (typeof store.insertWithinCap !== "function") return;
      const since = "2026-01-01T00:00:00.000Z";
      const answers = await Promise.all(
        [0, 1, 2, 3, 4].map((i) => store.insertWithinCap!(sampleRecord({ requestId: `crq_c${i}`, idempotencyKey: `kc${i}` }), since, 2)),
      );
      assert.equal(answers.filter(Boolean).length, 2);
      assert.equal(await store.countSubmittedSince("user_a", since), 2);
      // Requests before since do not count against it.
      assert.equal(await store.insertWithinCap(sampleRecord({ requestId: "crq_late", idempotencyKey: "kl" }), "2027-01-01T00:00:00.000Z", 1), true);
      // A used key still fails like insert.
      await assert.rejects(store.insertWithinCap(sampleRecord({ requestId: "crq_dup", idempotencyKey: "kl" }), "2027-01-01T00:00:00.000Z", 5));
    });

    t.it("links a duplicate only to an open request, at the expected revision, when the store offers it", async () => {
      const store = await makeStore();
      if (typeof store.linkDuplicate !== "function") return;
      const a = sampleRecord({ requestId: "crq_a", idempotencyKey: "ka", principal: "user_a" });
      const b = sampleRecord({ requestId: "crq_b", idempotencyKey: "kb", principal: "user_b" });
      const c = sampleRecord({ requestId: "crq_c", idempotencyKey: "kc", principal: "user_c", status: "declined" });
      for (const r of [a, b, c]) await store.insert(r);
      const mark = (r: ChangeRequestRecord, to: string): ChangeRequestRecord => ({
        ...r,
        status: "duplicate",
        duplicateOf: to,
        unread: true,
        revision: r.revision + 1,
        updatedAt: "2026-01-06T00:00:00.000Z",
      });
      assert.equal(await store.linkDuplicate(mark(a, "crq_c"), 1, "crq_c"), "survivor_closed");
      assert.equal(await store.linkDuplicate(mark(a, "crq_a"), 1, "crq_a"), "survivor_closed");
      assert.equal(await store.linkDuplicate(mark(a, "crq_missing"), 1, "crq_missing"), "not_found");
      assert.equal(await store.linkDuplicate(mark(a, "crq_b"), 7, "crq_b"), "stale");
      assert.equal((await store.get("crq_a"))?.status, "received");
      assert.equal(await store.linkDuplicate(mark(a, "crq_b"), 1, "crq_b"), "linked");
      assert.deepEqual(await store.get("crq_a"), mark(a, "crq_b"));
      // B into A now finds A a duplicate: no circle.
      assert.equal(await store.linkDuplicate(mark(b, "crq_a"), 1, "crq_a"), "survivor_closed");
      assert.equal((await store.get("crq_b"))?.status, "received");
      // Opposite links at once: at most one goes through.
      const d = sampleRecord({ requestId: "crq_d", idempotencyKey: "kd", principal: "user_d" });
      const e = sampleRecord({ requestId: "crq_e", idempotencyKey: "ke", principal: "user_e" });
      await store.insert(d);
      await store.insert(e);
      const both = await Promise.all([store.linkDuplicate(mark(d, "crq_e"), 1, "crq_e"), store.linkDuplicate(mark(e, "crq_d"), 1, "crq_d")]);
      assert.equal(both.filter((x) => x === "linked").length, 1);
    });

    t.it("finds the duplicates of given requests, when the store offers it", async () => {
      const store = await makeStore();
      if (typeof store.duplicatesOf !== "function") return;
      await store.insert(sampleRecord({ requestId: "crq_s", idempotencyKey: "ks", principal: "user_s" }));
      await store.insert(sampleRecord({ requestId: "crq_1", idempotencyKey: "k1", principal: "user_1", status: "duplicate", duplicateOf: "crq_s" }));
      const two = sampleRecord({ requestId: "crq_2", idempotencyKey: "k2", principal: "user_2" });
      await store.insert(two);
      assert.equal(await store.update({ ...two, status: "duplicate", duplicateOf: "crq_s", revision: 2 }, 1), true);
      await store.insert(sampleRecord({ requestId: "crq_3", idempotencyKey: "k3", principal: "user_3", status: "duplicate", duplicateOf: "crq_1" }));
      // A record that names duplicateOf without being a duplicate does not count.
      await store.insert(sampleRecord({ requestId: "crq_4", idempotencyKey: "k4", principal: "user_4", duplicateOf: "crq_s" }));
      const found = (await store.duplicatesOf(["crq_s", "crq_none"])).sort((x, y) => (x.requestId < y.requestId ? -1 : 1));
      assert.deepEqual(found, [
        { requestId: "crq_1", principal: "user_1", duplicateOf: "crq_s" },
        { requestId: "crq_2", principal: "user_2", duplicateOf: "crq_s" },
      ]);
      assert.deepEqual(await store.duplicatesOf([]), []);
    });

    t.it("updates a record in place when the revision matches", async () => {
      const store = await makeStore();
      await store.insert(sampleRecord());
      const changed = sampleRecord({ status: "shipped", unread: true, revision: 2, updatedAt: "2026-01-06T00:00:00.000Z" });
      assert.equal(await store.update(changed, 1), true);
      assert.deepEqual(await store.get("crq_sample"), changed);
    });

    t.it("refuses an update based on a stale read", async () => {
      const store = await makeStore();
      await store.insert(sampleRecord());
      assert.equal(await store.update(sampleRecord({ status: "shipped", revision: 2 }), 1), true);
      // A writer that read revision 1 must not overwrite the newer record.
      assert.equal(await store.update(sampleRecord({ status: "withdrawn", revision: 2 }), 1), false);
      assert.equal((await store.get("crq_sample"))?.status, "shipped");
    });

    t.it("lists one principal's records newest first, with filters and pages", async () => {
      const store = await makeStore();
      const days = ["01", "02", "03", "04"];
      for (const [i, d] of days.entries()) {
        await store.insert(
          sampleRecord({
            requestId: `crq_${i}`,
            idempotencyKey: `k${i}`,
            updatedAt: `2026-01-${d}T00:00:00.000Z`,
            status: i % 2 === 0 ? "received" : "shipped",
            about: i === 3 ? "spec" : "app",
          }),
        );
      }
      await store.insert(sampleRecord({ requestId: "crq_x", principal: "user_b", idempotencyKey: "kx" }));

      const all = await store.list("user_a", {});
      assert.deepEqual(all.items.map((r) => r.requestId), ["crq_3", "crq_2", "crq_1", "crq_0"]);

      const shipped = await store.list("user_a", { status: ["shipped"] });
      assert.deepEqual(shipped.items.map((r) => r.requestId), ["crq_3", "crq_1"]);

      const spec = await store.list("user_a", { about: "spec" });
      assert.deepEqual(spec.items.map((r) => r.requestId), ["crq_3"]);

      const recent = await store.list("user_a", { updatedSince: "2026-01-03T00:00:00.000Z" });
      assert.deepEqual(recent.items.map((r) => r.requestId), ["crq_3", "crq_2"]);

      const first = await store.list("user_a", { limit: 3 });
      assert.equal(first.items.length, 3);
      assert.ok(first.nextCursor);
      const second = await store.list("user_a", { limit: 3, cursor: first.nextCursor });
      assert.deepEqual(second.items.map((r) => r.requestId), ["crq_0"]);
      assert.equal(second.nextCursor, undefined);

      const everyone = await store.list(null, {});
      assert.equal(everyone.items.length, 5);
    });

    t.it("pages by position, so a record that changes between pages makes none repeat or go missing", async () => {
      const store = await makeStore();
      for (let i = 0; i < 5; i += 1) {
        await store.insert(sampleRecord({ requestId: `crq_p${i}`, idempotencyKey: `kp${i}`, updatedAt: `2026-01-0${i + 1}T00:00:00.000Z` }));
      }
      const first = await store.list("user_a", { limit: 2 });
      assert.deepEqual(first.items.map((r) => r.requestId), ["crq_p4", "crq_p3"]);
      // A record on the first page changes and moves to the top.
      const moved = (await store.get("crq_p3"))!;
      assert.equal(await store.update({ ...moved, revision: moved.revision + 1, updatedAt: "2026-02-01T00:00:00.000Z" }, moved.revision), true);
      const second = await store.list("user_a", { limit: 2, cursor: first.nextCursor });
      assert.deepEqual(second.items.map((r) => r.requestId), ["crq_p2", "crq_p1"]);
      const third = await store.list("user_a", { limit: 2, cursor: second.nextCursor });
      assert.deepEqual(third.items.map((r) => r.requestId), ["crq_p0"]);
      assert.equal(third.nextCursor, undefined);
    });

    t.it("scans in creation order, where a record that changes during the scan is still read once", async () => {
      const store = await makeStore();
      for (let i = 0; i < 5; i += 1) {
        await store.insert(
          sampleRecord({ requestId: `crq_s${i}`, idempotencyKey: `ks${i}`, createdAt: `2026-01-0${i + 1}T00:00:00.000Z`, updatedAt: `2026-01-0${i + 1}T00:00:00.000Z` }),
        );
      }
      // Ties on createdAt are broken by requestId.
      await store.insert(sampleRecord({ requestId: "crq_s1b", idempotencyKey: "ks1b", createdAt: "2026-01-02T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z" }));
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await store.list(null, { order: "created", limit: 2, ...(cursor ? { cursor } : {}) });
        seen.push(...page.items.map((r) => r.requestId));
        if (pages === 0) {
          // The oldest unread record changes: by updatedAt it would jump ahead of the scan.
          const later = (await store.get("crq_s4"))!;
          await store.update({ ...later, revision: later.revision + 1, updatedAt: "2026-03-01T00:00:00.000Z" }, later.revision);
        }
        cursor = page.nextCursor;
        pages += 1;
      } while (cursor && pages < 10);
      assert.deepEqual(seen, ["crq_s0", "crq_s1", "crq_s1b", "crq_s2", "crq_s3", "crq_s4"]);
    });

    t.it("counts submissions and unread updates per principal", async () => {
      const store = await makeStore();
      await store.insert(sampleRecord({ requestId: "a", idempotencyKey: "a", createdAt: "2026-01-01T00:00:00.000Z" }));
      await store.insert(sampleRecord({ requestId: "b", idempotencyKey: "b", createdAt: "2026-01-02T00:00:00.000Z", unread: true }));
      await store.insert(sampleRecord({ requestId: "c", idempotencyKey: "c", principal: "user_b", createdAt: "2026-01-02T00:00:00.000Z", unread: true }));
      assert.equal(await store.countSubmittedSince("user_a", "2026-01-01T12:00:00.000Z"), 1);
      assert.equal(await store.oldestSubmittedSince("user_a", "2025-12-31T00:00:00.000Z"), "2026-01-01T00:00:00.000Z");
      assert.equal(await store.oldestSubmittedSince("user_a", "2026-02-01T00:00:00.000Z"), null);
      assert.equal(await store.countUnread("user_a"), 1);
    });

    t.it("stores and filters gaps", async () => {
      const store = await makeStore();
      await store.insertGap({ principal: "user_a", target: "list_things", reason: "empty_result", at: "2026-01-01T00:00:00.000Z" });
      await store.insertGap({ principal: "user_b", target: "list_things", reason: "validation_error", at: "2026-01-02T00:00:00.000Z" });
      assert.equal((await store.listGaps("user_a")).length, 1);
      assert.equal((await store.listGaps(null)).length, 2);
      assert.equal((await store.listGaps(null, "2026-01-01T12:00:00.000Z")).length, 1);
    });

    t.it("answers the health check as reachable, on an empty store and a used one", async () => {
      const store = await makeStore();
      const errors: unknown[] = [];
      const onError = (e: unknown) => void errors.push(e);
      assert.deepEqual(await checkHealth({ store, onError }), { ok: true, store: "reachable" });
      await store.insert(sampleRecord());
      assert.deepEqual(await checkHealth({ store, onError }), { ok: true, store: "reachable" });
      assert.deepEqual(errors, []);
    });
  });
}

export function runFeedStoreConformance(t: TestApi, makeStore: () => ChangeFeedStore | Promise<ChangeFeedStore>): void {
  const entry = (changeId: string, overrides: Record<string, unknown> = {}) => ({
    changeId,
    version: "1.1.0",
    publishedAt: "2026-01-05T12:00:00.000Z",
    type: "added" as const,
    breaking: false,
    summary: `Change ${changeId}.`,
    availability: "all" as const,
    ...overrides,
  });

  t.describe("ChangeFeedStore conformance", () => {
    t.it("gives each entry a higher seq and round-trips it unchanged", async () => {
      const store = await makeStore();
      const a = await store.appendChange(entry("chg_a"));
      const b = await store.appendChange(
        entry("chg_b", {
          type: "deprecated",
          removeAfter: "2027-02-01",
          changed: [{ type: "tool", name: "export_csv" }],
          availability: "requester",
          releasedTo: ["user_a"],
          resolves: [{ requestId: "crq_1", principal: "user_a" }],
        }),
      );
      assert.ok(b.seq > a.seq);
      assert.deepEqual(await store.listChanges(), [b, a]);
    });

    t.it("lists only entries after a seq, highest first", async () => {
      const store = await makeStore();
      const a = await store.appendChange(entry("chg_a"));
      const b = await store.appendChange(entry("chg_b"));
      const c = await store.appendChange(entry("chg_c"));
      assert.deepEqual((await store.listChanges(a.seq)).map((x) => x.changeId), ["chg_c", "chg_b"]);
      assert.deepEqual(await store.listChanges(c.seq), []);
      assert.equal(b.changeId, "chg_b");
    });

    t.it("keeps one reader row per principal", async () => {
      const store = await makeStore();
      assert.equal(await store.getReader("user_a"), null);
      await store.putReader({ principal: "user_a", seenSeq: 3, muted: false });
      await store.putReader({ principal: "user_a", seenSeq: 5, muted: true });
      await store.putReader({ principal: "user_b", seenSeq: 1, muted: false });
      assert.deepEqual(await store.getReader("user_a"), { principal: "user_a", seenSeq: 5, muted: true });
      assert.deepEqual(await store.getReader("user_b"), { principal: "user_b", seenSeq: 1, muted: false });
    });

    t.it("moves a reader forward only, and keeps the notice switch apart from its place", async () => {
      const store = await makeStore();
      if (!store.advanceReader || !store.setReaderMuted) return;
      await store.advanceReader("user_a", 4);
      assert.deepEqual(await store.getReader("user_a"), { principal: "user_a", seenSeq: 4, muted: false });
      await store.setReaderMuted("user_a", true, 99);
      await store.advanceReader("user_a", 2);
      assert.deepEqual(await store.getReader("user_a"), { principal: "user_a", seenSeq: 4, muted: true });
      await store.advanceReader("user_a", 7);
      assert.deepEqual(await store.getReader("user_a"), { principal: "user_a", seenSeq: 7, muted: true });
      await store.setReaderMuted("user_b", true, 3);
      assert.deepEqual(await store.getReader("user_b"), { principal: "user_b", seenSeq: 3, muted: true });
      await Promise.all([store.advanceReader("user_c", 5), store.setReaderMuted("user_c", true, 1)]);
      assert.equal((await store.getReader("user_c"))?.muted, true);
    });
  });
}
