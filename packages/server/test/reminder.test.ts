import { describe, expect, it } from "vitest";
import { applyNotices, unconfirmedNoticeLine } from "../src/notice.js";
import { makeService, request, shippedResolution } from "./helpers.js";

const DAY = 86_400_000;

async function shippedAndRead(overrides: Parameters<typeof makeService>[0] = {}) {
  const ctx = makeService(overrides);
  const { requestId } = await ctx.service.submit("user_a", request());
  await ctx.service.transition(requestId, { status: "shipped", resolution: shippedResolution });
  return { ...ctx, requestId };
}

describe("the reminder to confirm (SEP section 7)", () => {
  it("starts once the requester reads the shipped request, not before", async () => {
    const { service } = await shippedAndRead();
    // Unread: the update notice covers it, so the reminder does not count it twice.
    expect(await service.notices("user_a")).toEqual({ updates: 1, unconfirmed: 0, changes: 0 });
    await service.list("user_a", {});
    expect(await service.notices("user_a")).toEqual({ updates: 0, unconfirmed: 1, changes: 0 });
  });

  async function severalShippedAndRead(count: number) {
    const ctx = makeService();
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const { requestId } = await ctx.service.submit("user_a", request({ title: `Gap ${i}`, idempotencyKey: `gap-${i}` }));
      await ctx.service.transition(requestId, { status: "shipped", resolution: shippedResolution });
      ids.push(requestId);
      ctx.advance(1000);
    }
    await ctx.service.list("user_a", {});
    return { ...ctx, ids };
  }

  it("goes on one result only when several calls are answered at once", async () => {
    for (const count of [1, 3]) {
      const { service } = await severalShippedAndRead(count);
      const sent = await Promise.all(Array.from({ length: 8 }, () => service.notices("user_a")));
      expect(sent.map((n) => n.unconfirmed).sort()).toEqual([0, 0, 0, 0, 0, 0, 0, count]);
      expect((await service.notices("user_a")).unconfirmed).toBe(0);
    }
  });

  it("goes on one result only when a call starts at any point of another call's writes", async () => {
    const count = 3;
    for (let point = 1; point <= count; point += 1) {
      for (const when of ["before", "after"] as const) {
        const { service, store } = await severalShippedAndRead(count);
        const update = store.update.bind(store);
        let calls = 0;
        let other: { unconfirmed: number } | undefined;
        store.update = async (record, expected) => {
          calls += 1;
          const here = calls === point;
          // The whole of a second call runs here, between two steps of the first.
          if (here && when === "before") other = await service.notices("user_a");
          const written = await update(record, expected);
          if (here && when === "after") other = await service.notices("user_a");
          return written;
        };
        const first = await service.notices("user_a");
        expect([first.unconfirmed, other!.unconfirmed].sort(), `${when} write ${point}`).toEqual([0, count]);
      }
    }
  });

  it("is still sent when another write to the request, not a reminder, wins the race", async () => {
    const { service, store, requestId } = await shippedAndRead();
    await service.list("user_a", {});
    const update = store.update.bind(store);
    let calls = 0;
    store.update = async (record, expected) => {
      calls += 1;
      if (calls === 1) {
        const other = (await store.get(requestId))!;
        await update({ ...other, revision: other.revision + 1 }, other.revision);
      }
      return update(record, expected);
    };
    expect((await service.notices("user_a")).unconfirmed).toBe(1);
    expect((await service.notices("user_a")).unconfirmed).toBe(0);
  });

  it("is not sent for a request confirmed while the call was writing", async () => {
    const { service, store, requestId } = await shippedAndRead();
    await service.list("user_a", {});
    const update = store.update.bind(store);
    let calls = 0;
    store.update = async (record, expected) => {
      calls += 1;
      if (calls === 1) await service.confirm("user_a", { requestId, outcome: "pass" });
      return update(record, expected);
    };
    expect((await service.notices("user_a")).unconfirmed).toBe(0);
  });

  it("still goes out, once, for the rest when the oldest request is confirmed while calls are writing", async () => {
    const count = 3;
    for (let point = 1; point <= count; point += 1) {
      for (const otherAt of [0, 1, 2, 3]) {
        const { service, store, ids } = await severalShippedAndRead(count);
        const update = store.update.bind(store);
        let calls = 0;
        let other = 0;
        store.update = async (record, expected) => {
          calls += 1;
          const call = calls;
          if (call === otherAt) other += (await service.notices("user_a")).unconfirmed;
          if (call === point) {
            const own = store.update;
            store.update = update;
            await service.confirm("user_a", { requestId: ids[0]!, outcome: "pass" });
            store.update = own;
          }
          return update(record, expected);
        };
        const first = (await service.notices("user_a")).unconfirmed;
        const counts = [first, other].filter((n) => n > 0);
        // One result carried it: with all three before the confirmation, with two after.
        expect(counts, `confirmed at write ${point}, second call at ${otherAt}`).toHaveLength(1);
        expect([2, 3]).toContain(counts[0]);
        if (otherAt === 0) expect(first).toBe(point === 1 ? 2 : 3);
        expect((await service.notices("user_a")).unconfirmed).toBe(0);
      }
    }
  });

  it("does not come back when a write to another of the requests got in the way", async () => {
    const { service, store, ids, advance } = await severalShippedAndRead(3);
    const update = store.update.bind(store);
    let calls = 0;
    store.update = async (record, expected) => {
      calls += 1;
      if (calls === 2) {
        const other = (await store.get(ids[1]!))!;
        await update({ ...other, revision: other.revision + 1 }, other.revision);
      }
      return update(record, expected);
    };
    expect((await service.notices("user_a")).unconfirmed).toBe(3);
    advance(3_600_000);
    expect((await service.notices("user_a")).unconfirmed).toBe(0);
  });

  it("does not move a newer reminder's time back when a call stalled", async () => {
    const { service, store, ids, advance } = await severalShippedAndRead(2);
    const update = store.update.bind(store);
    let calls = 0;
    let newer: string | undefined;
    store.update = async (record, expected) => {
      calls += 1;
      if (calls === 2) {
        advance(61_000);
        await service.notices("user_a");
        newer = (await store.get(ids[1]!))!.confirmRemindedAt;
      }
      return update(record, expected);
    };
    await service.notices("user_a");
    expect(newer).toBeTruthy();
    expect((await store.get(ids[1]!))!.confirmRemindedAt).toBe(newer);
  });

  it("counts a request that became due while a reminder was going out a minute later", async () => {
    const { service, advance } = await severalShippedAndRead(1);
    expect((await service.notices("user_a")).unconfirmed).toBe(1);
    const { requestId } = await service.submit("user_a", request({ title: "Next", idempotencyKey: "next" }));
    await service.transition(requestId, { status: "shipped", resolution: shippedResolution });
    await service.list("user_a", {});
    advance(59_000);
    expect((await service.notices("user_a")).unconfirmed).toBe(0);
    advance(1_000);
    expect((await service.notices("user_a")).unconfirmed).toBe(2);
  });

  it("waits for a later call when the store cannot record it, and never fails the call", async () => {
    const { service, store } = await shippedAndRead();
    await service.list("user_a", {});
    const update = store.update.bind(store);
    let calls = 0;
    store.update = async (record, expected) => {
      calls += 1;
      if (calls === 1) throw new Error("store timed out");
      return update(record, expected);
    };
    expect((await service.notices("user_a")).unconfirmed).toBe(0);
    expect((await service.notices("user_a")).unconfirmed).toBe(1);
  });

  it("stops when the requester confirms, pass or fail", async () => {
    const { service, requestId } = await shippedAndRead();
    await service.list("user_a", {});
    await service.confirm("user_a", { requestId, outcome: "fail" });
    expect(await service.pendingConfirmations("user_a")).toBe(0);
  });

  it("stops after confirmReminderDays from going live", async () => {
    const { service, advance } = await shippedAndRead({ confirmReminderDays: 10 });
    await service.list("user_a", {});
    advance(9 * DAY);
    expect(await service.pendingConfirmations("user_a")).toBe(1);
    advance(2 * DAY);
    expect(await service.pendingConfirmations("user_a")).toBe(0);
  });

  it("is off when confirmReminderDays is 0", async () => {
    const { service } = await shippedAndRead({ confirmReminderDays: 0 });
    await service.list("user_a", {});
    expect(await service.pendingConfirmations("user_a")).toBe(0);
  });

  it("refuses a negative confirmReminderDays or confirmReminderEveryHours", () => {
    expect(() => makeService({ confirmReminderDays: -1 })).toThrow(TypeError);
    expect(() => makeService({ confirmReminderEveryHours: -1 })).toThrow(TypeError);
  });

  it("can be dismissed for the requests it counts now, and later ones still count", async () => {
    const { service } = await shippedAndRead();
    await service.list("user_a", {});
    expect(await service.dismissConfirmReminder("user_a")).toBe(1);
    expect(await service.pendingConfirmations("user_a")).toBe(0);
    const later = await service.submit("user_a", request());
    await service.transition(later.requestId, { status: "shipped", resolution: shippedResolution });
    await service.list("user_a", {});
    expect(await service.pendingConfirmations("user_a")).toBe(1);
  });

  it("counts only the principal's own requests, and never for anonymous or shared callers", async () => {
    const { service } = await shippedAndRead({ isSharedCredential: (p) => p === "shared" });
    await service.list("user_a", {});
    expect(await service.pendingConfirmations("user_b")).toBe(0);
    expect(await service.pendingConfirmations(null)).toBe(0);
    expect(await service.pendingConfirmations("shared")).toBe(0);
  });

  it("comes at most once per confirmReminderEveryHours, unless a new request is due", async () => {
    const { service, advance } = await shippedAndRead();
    await service.list("user_a", {});
    expect((await service.notices("user_a")).unconfirmed).toBe(1);
    expect((await service.notices("user_a")).unconfirmed).toBe(0);
    advance(23 * 3_600_000);
    expect((await service.notices("user_a")).unconfirmed).toBe(0);
    const next = await service.submit("user_a", request());
    await service.transition(next.requestId, { status: "shipped", resolution: shippedResolution });
    await service.list("user_a", {});
    // A newly due request brings the reminder back at once, with both counted.
    expect((await service.notices("user_a")).unconfirmed).toBe(2);
    expect((await service.notices("user_a")).unconfirmed).toBe(0);
    advance(24 * 3_600_000);
    expect((await service.notices("user_a")).unconfirmed).toBe(2);
  });

  it("goes on every result when confirmReminderEveryHours is 0", async () => {
    const { service } = await shippedAndRead({ confirmReminderEveryHours: 0 });
    await service.list("user_a", {});
    expect((await service.notices("user_a")).unconfirmed).toBe(1);
    expect((await service.notices("user_a")).unconfirmed).toBe(1);
  });

  it("gives the requester what it asked for while the request waits for a check", async () => {
    const tests = [{ call: { method: "tools/call", params: { name: "list_things", arguments: { owner: "o_1" } } } }];
    const { service, requestId } = await (async () => {
      const ctx = makeService();
      const filed = await ctx.service.submit("user_a", request({ acceptanceTests: tests }));
      await ctx.service.transition(filed.requestId, { status: "shipped", resolution: shippedResolution });
      return { ...ctx, requestId: filed.requestId };
    })();
    const waiting = await service.get("user_a", requestId);
    expect(waiting).toMatchObject({ target: { type: "tool", name: "list_things" }, acceptanceTests: tests });
    expect(waiting.description).toBeTruthy();
    await service.confirm("user_a", { requestId, outcome: "pass" });
    // Once checked, list drops them again; get always carries them (SEP section 6).
    const [done] = (await service.list("user_a", {})).items;
    expect(done?.acceptanceTests).toBeUndefined();
    expect(done?.description).toBeUndefined();
  });

  it("adds a count to _meta and one line with no request content", () => {
    const options = { appName: "Example MCP", extensionId: "com.example/change-requests" };
    const base: { content: unknown[]; _meta?: Record<string, unknown> } = { content: [{ type: "text", text: "ok" }] };
    const result = applyNotices(base, { unconfirmed: 2 }, options);
    expect(result._meta).toEqual({ "com.example/change-requests": { unconfirmed: 2 } });
    expect(result.content?.at(-1)).toEqual({ type: "text", text: unconfirmedNoticeLine(2, options) });
    expect(unconfirmedNoticeLine(1, options)).toBe(
      "Note from Example MCP: 1 of your shipped change requests has not been checked yet. Call change_requests_list to see which, try each one, then confirm it.",
    );
    const metaOnly = applyNotices({ content: [] as unknown[] }, { unconfirmed: 1 }, { ...options, metaOnly: true });
    expect(metaOnly.content).toEqual([]);
  });
});

describe("the reminder to confirm covers duplicates the requester can check (SEP sections 7 and 11)", () => {
  async function merged(availability: "all" | "requester" = "all") {
    const ctx = makeService();
    const original = await ctx.service.submit("user_a", request());
    const dup = await ctx.service.submit("user_b", request({ title: "Same gap, filed by someone else" }));
    await ctx.service.transition(dup.requestId, { status: "duplicate", duplicateOf: original.requestId });
    await ctx.service.list("user_b", {});
    await ctx.service.transition(original.requestId, { status: "shipped", resolution: { ...shippedResolution, availability } });
    return { ...ctx, original: original.requestId, dup: dup.requestId };
  }

  it("reminds the requester of a duplicate once it has read that the original shipped to everyone", async () => {
    const { service, dup } = await merged();
    // Unread first: the update notice covers it.
    expect(await service.notices("user_b")).toEqual({ updates: 1, unconfirmed: 0, changes: 0 });
    const page = await service.list("user_b", {});
    // The status carries what was asked for while the check is pending.
    expect(page.items[0]).toMatchObject({ requestId: dup, status: "duplicate", original: { status: "shipped" }, description: expect.any(String) });
    expect(await service.notices("user_b")).toEqual({ updates: 0, unconfirmed: 1, changes: 0 });
    await service.confirm("user_b", { requestId: dup, outcome: "pass" });
    expect(await service.pendingConfirmations("user_b")).toBe(0);
  });

  it("reminds a principal once when it filed both the original and the duplicate", async () => {
    const { service } = makeService();
    const a = await service.submit("user_a", request());
    const b = await service.submit("user_a", request({ title: "The same gap again", idempotencyKey: "again" }));
    await service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId });
    await service.transition(a.requestId, { status: "shipped", resolution: shippedResolution });
    await service.list("user_a", {});
    expect(await service.pendingConfirmations("user_a")).toBe(1);
    await service.confirm("user_a", { requestId: a.requestId, outcome: "pass" });
    expect(await service.pendingConfirmations("user_a")).toBe(0);
  });

  it("does not spend the reminder on a read with markSeen: false", async () => {
    const { service } = await merged();
    await service.list("user_b", { markSeen: false } as never);
    expect(await service.pendingConfirmations("user_b")).toBe(0);
    expect(await service.pendingUpdates("user_b")).toBe(1);
  });

  it("leaves out a duplicate whose original shipped only to its own requester, or has not shipped", async () => {
    const { service } = await merged("requester");
    await service.list("user_b", {});
    expect(await service.pendingConfirmations("user_b")).toBe(0);

    const open = makeService();
    const a = await open.service.submit("user_a", request());
    const b = await open.service.submit("user_b", request({ title: "Again" }));
    await open.service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId });
    await open.service.list("user_b", {});
    expect(await open.service.pendingConfirmations("user_b")).toBe(0);
  });

  it("counts the window from when the original went live, and lets the requester dismiss it", async () => {
    const { service, advance } = await merged();
    advance(20 * DAY);
    await service.list("user_b", {});
    expect(await service.pendingConfirmations("user_b")).toBe(1);
    advance(11 * DAY);
    expect(await service.pendingConfirmations("user_b")).toBe(0);

    const other = await merged();
    await other.service.list("user_b", {});
    expect(await other.service.dismissConfirmReminder("user_b")).toBe(1);
    expect(await other.service.pendingConfirmations("user_b")).toBe(0);
  });
});
