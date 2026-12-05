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

  it("still sends the count when writing the reminder time fails or loses a race", async () => {
    const { service, store } = await shippedAndRead();
    await service.list("user_a", {});
    const update = store.update.bind(store);
    let calls = 0;
    store.update = async (record, expected) => {
      calls += 1;
      if (calls === 1) return false; // another call got there first
      if (calls === 2) throw new Error("store timed out");
      return update(record, expected);
    };
    expect((await service.notices("user_a")).unconfirmed).toBe(1);
    expect((await service.notices("user_a")).unconfirmed).toBe(1);
    expect(calls).toBe(2);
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
