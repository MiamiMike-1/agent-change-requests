import { describe, expect, it } from "vitest";
import { ChangeRequestError } from "../src/errors.js";
import { makeService, request, shippedResolution } from "./helpers.js";

async function reason(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ChangeRequestError) return e.reason;
    throw e;
  }
  return "no error";
}

describe("submit", () => {
  it("stores a request and returns its id and status", async () => {
    const { service, events } = makeService();
    const result = await service.submit("user_a", request());
    expect(result).toEqual({ requestId: "crq_1", status: "received", duplicateOf: null, demand: 1 });
    expect(events).toHaveLength(1);
  });

  it("returns the first answer for a repeated idempotency key", async () => {
    const { service } = makeService();
    const first = await service.submit("user_a", request({ idempotencyKey: "same" }));
    const again = await service.submit("user_a", request({ idempotencyKey: "same", title: "Different" }));
    expect(first.replayed).toBeUndefined();
    expect(again).toEqual({ ...first, replayed: true });
    const other = await service.submit("user_b", request({ idempotencyKey: "same" }));
    expect(other.requestId).not.toBe(first.requestId);
  });

  it("refuses a caller with no principal", async () => {
    const { service } = makeService();
    expect(await reason(service.submit(null, request()))).toBe("unauthenticated");
  });

  it("refuses kinds the server did not advertise", async () => {
    const { service } = makeService({ kinds: ["bug"] });
    expect(await reason(service.submit("user_a", request()))).toBe("kind_unsupported");
  });

  it("refuses acceptance tests when the server does not take them", async () => {
    const { service } = makeService({ acceptanceTests: false });
    const tests = [{ call: { method: "tools/call", params: { name: "list_things" } } }];
    expect(await reason(service.submit("user_a", request({ acceptanceTests: tests })))).toBe("tests_unsupported");
  });

  it("enforces the field limits from the spec", async () => {
    const { service } = makeService();
    const cases: Record<string, unknown>[] = [
      { title: "x".repeat(121) },
      { description: "x".repeat(4001) },
      { target: { type: "tool" } },
      { context: { cause: "x".repeat(501) } },
      { context: { attempts: [{}, {}, {}, {}, {}, {}] } },
      { acceptanceTests: Array.from({ length: 11 }, () => ({ call: { method: "tools/call" } })) },
      { acceptanceTests: [{ call: { method: "tools/list" } }] },
      { acceptanceTests: [{ call: { method: "tools/call" }, expect: { textContains: ["a", "b", "c", "d", "e", "f"] } }] },
      { impact: { severity: "extreme" } },
    ];
    for (const c of cases) expect(await reason(service.submit("user_a", request(c)))).toBe("invalid_params");
  });

  it("stores an unrecognized failure mode unchanged", async () => {
    const { service, store } = makeService();
    const { requestId } = await service.submit("user_a", request({ failureMode: "com.example/quota_reset" }));
    expect((await store.get(requestId))?.failureMode).toBe("com.example/quota_reset");
  });

  it("caps submissions per principal per day", async () => {
    const { service, advance } = makeService({ dailyCap: 2 });
    await service.submit("user_a", request());
    advance(60_000);
    await service.submit("user_a", request());
    try {
      await service.submit("user_a", request());
      expect.unreachable();
    } catch (e) {
      expect((e as ChangeRequestError).reason).toBe("rate_limited");
      expect((e as ChangeRequestError).retryAfterMs).toBe(24 * 60 * 60 * 1000 - 60_000);
    }
    await service.submit("user_b", request());
  });

  it("answers a same-key retry that races its original for the last slot as a retry", async () => {
    const { service } = makeService({ dailyCap: 2 });
    await service.submit("user_a", request({ idempotencyKey: "first" }));
    const [one, two] = await Promise.all([
      service.submit("user_a", request({ idempotencyKey: "again" })),
      service.submit("user_a", request({ idempotencyKey: "again" })),
    ]);
    expect(two.requestId).toBe(one.requestId);
  });

  it("holds the cap for concurrent submits on a store that checks and inserts in one step", async () => {
    const { service, store } = makeService({ dailyCap: 2 });
    const results = await Promise.allSettled(
      [0, 1, 2, 3, 4].map((i) => service.submit("user_a", request({ idempotencyKey: `burst-${i}`, title: `Burst ${i}` }))),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(refused.every((r) => (r.reason as ChangeRequestError).reason === "rate_limited")).toBe(true);
    expect(await store.countSubmittedSince("user_a", "2026-01-01T00:00:00.000Z")).toBe(2);
  });

  it("marks requests about the change request tools as about the spec", async () => {
    const { service, store } = makeService();
    const spec = await service.submit("user_a", request({ target: { type: "tool", name: "change_requests_list" } }));
    const app = await service.submit("user_a", request());
    const told = await service.submit("user_a", request({ about: "spec", target: { type: "server" } }));
    expect((await store.get(spec.requestId))?.about).toBe("spec");
    expect((await store.get(app.requestId))?.about).toBe("app");
    expect((await store.get(told.requestId))?.about).toBe("spec");
  });

  it("keeps a request about whats_new as about the app, since it lists the server's own changes", async () => {
    const { service, store } = makeService();
    const feed = await service.submit("user_a", request({ target: { type: "tool", name: "whats_new" } }));
    expect((await store.get(feed.requestId))?.about).toBe("app");
    const told = await service.submit("user_a", request({ about: "spec", target: { type: "tool", name: "whats_new" } }));
    expect((await store.get(told.requestId))?.about).toBe("spec");
  });
});

describe("reading a request back", () => {
  const filed = {
    target: { type: "tool", name: "list_things" },
    failureMode: "capability_missing",
    impact: { severity: "medium", frequency: "recurring", blocked: false, detectability: "immediate" },
    acceptanceTests: [{ call: { method: "tools/call", params: { name: "list_things", arguments: { owner: "o_1" } } }, expect: { isError: false } }],
  };

  it("get returns what the requester filed and the stage times; list does not", async () => {
    const { service } = makeService();
    const { requestId } = await service.submit("user_a", request(filed));
    const got = await service.get("user_a", requestId);
    expect(got.description).toBe(request().description);
    expect(got.target).toEqual(filed.target);
    expect(got.failureMode).toBe("capability_missing");
    expect(got.impact).toEqual(filed.impact);
    expect(got.acceptanceTests).toHaveLength(1);
    expect(got.stages?.requested).toBeDefined();
    const [listed] = (await service.list("user_a")).items;
    expect(listed?.description).toBeUndefined();
    expect(listed?.failureMode).toBeUndefined();
    expect(listed?.stages).toBeUndefined();
  });

  it("a ticket reads the filed request too", async () => {
    const { service } = makeService({ anonymous: true });
    const { requestId, ticket } = await service.submit(null, request(filed));
    const got = await service.get(null, requestId, ticket);
    expect(got.failureMode).toBe("capability_missing");
    expect(got.target).toEqual(filed.target);
  });
});

describe("anonymous retries", () => {
  it("returns the first result, ticket included, only to a retry of the same request", async () => {
    const { service } = makeService({ anonymous: true });
    const mine = request({ idempotencyKey: "shared-key" });
    const first = await service.submit(null, mine);
    expect(await service.submit(null, mine)).toMatchObject({ requestId: first.requestId, ticket: first.ticket, replayed: true });
    // Another anonymous caller who happens to use, or guesses, the same key gets no ticket.
    const other = request({ idempotencyKey: "shared-key", title: "A different request entirely" });
    expect(await reason(service.submit(null, other))).toBe("invalid_params");
    expect((await service.listAll()).items).toHaveLength(1);
    // The same words about a different target, or with different tests, is a different request.
    const base = { kind: "bug", title: "Same words", description: "Same description.", idempotencyKey: "k2" };
    const filed = await service.submit(null, { ...base, target: { type: "tool", name: "list_invoices" } });
    expect(await reason(service.submit(null, { ...base, target: { type: "tool", name: "pay_invoice" } }))).toBe("invalid_params");
    expect(await reason(service.submit(null, base))).toBe("invalid_params");
    expect(await service.submit(null, { ...base, target: { name: "list_invoices", type: "tool" } })).toMatchObject({ ticket: filed.ticket, replayed: true });
    // What the request says it is about is part of it.
    expect(await reason(service.submit(null, { ...base, target: { type: "tool", name: "list_invoices" }, about: "spec" }))).toBe("invalid_params");
    // The relay label is not part of the request: a retry after it changed still replays.
    expect(await service.submit(null, { ...base, target: { type: "tool", name: "list_invoices" }, relayedBy: "Example MCP" })).toMatchObject({ ticket: filed.ticket, replayed: true });
  });

  it("replays a retry that leaves out about, even when this version would infer it differently", async () => {
    const { service, store } = makeService({ anonymous: true });
    const filed = request({ idempotencyKey: "older", target: { type: "extension", name: "Agent Change Requests" } });
    const first = await service.submit(null, filed);
    // An earlier version stored this one as about the app; this one infers spec.
    const stored = await service.recordOf(first.requestId);
    expect(stored.about).toBe("spec");
    expect(await store.update({ ...stored, about: "app", revision: stored.revision + 1 }, stored.revision)).toBe(true);
    expect(await service.submit(null, filed)).toMatchObject({ ticket: first.ticket, replayed: true });
    // An about the caller does send still has to match.
    expect(await reason(service.submit(null, { ...filed, about: "spec" }))).toBe("invalid_params");
  });

  it("still asks a retry to repeat an about the first caller chose against inference", async () => {
    const { service } = makeService({ anonymous: true });
    const chosen = request({ idempotencyKey: "chosen", about: "app", target: { type: "extension", name: "com.example/change-requests" } });
    const first = await service.submit(null, chosen);
    const { about: _about, ...withoutAbout } = chosen as Record<string, unknown>;
    expect(await reason(service.submit(null, withoutAbout as typeof chosen))).toBe("invalid_params");
    expect(await service.submit(null, chosen)).toMatchObject({ ticket: first.ticket, replayed: true });
  });

  it("checks a retry that loses a race to store the same key, too", async () => {
    const { service, store } = makeService({ anonymous: true });
    const first = await service.submit(null, request({ idempotencyKey: "raced" }));
    // The second caller's lookup finds nothing yet, then its insert meets the stored row.
    let lookups = 0;
    const find = store.findByIdempotencyKey.bind(store);
    store.findByIdempotencyKey = async (who, key) => (lookups++ === 0 ? null : find(who, key));
    expect(await reason(service.submit(null, request({ idempotencyKey: "raced", title: "Someone else's request" })))).toBe("invalid_params");
    lookups = 0;
    expect(await service.submit(null, request({ idempotencyKey: "raced" }))).toMatchObject({ ticket: first.ticket, replayed: true });
  });
});

describe("inbox", () => {
  it("shows a principal only its own requests", async () => {
    const { service } = makeService();
    const mine = await service.submit("user_a", request());
    await service.submit("user_b", request());
    const page = await service.list("user_a");
    expect(page.items.map((r) => r.requestId)).toEqual([mine.requestId]);
    expect(await reason(service.get("user_b", mine.requestId))).toBe("not_found");
  });

  it("counts an update until the requester reads it", async () => {
    const { service } = makeService();
    const { requestId } = await service.submit("user_a", request());
    expect(await service.pendingUpdates("user_a")).toBe(0);
    await service.transition(requestId, { status: "planned" });
    expect(await service.pendingUpdates("user_a")).toBe(1);
    expect(await service.pendingUpdates("user_b")).toBe(0);
    await service.list("user_a");
    expect(await service.pendingUpdates("user_a")).toBe(0);
    await service.transition(requestId, { status: "shipped", resolution: shippedResolution, version: "1.2.0" });
    const status = await service.get("user_a", requestId);
    expect(status).toMatchObject({ status: "shipped", version: "1.2.0", resolution: shippedResolution });
    expect(await service.pendingUpdates("user_a")).toBe(0);
  });

  it("gives a shared credential no notice and no inbox", async () => {
    const { service } = makeService({ isSharedCredential: (p) => p === "shared_key" });
    const { requestId } = await service.submit("shared_key", request());
    await service.transition(requestId, { status: "planned" });
    expect(await service.pendingUpdates("shared_key")).toBe(0);
    expect(await reason(service.list("shared_key"))).toBe("shared_credential");
  });

  it("filters the inbox by about", async () => {
    const { service } = makeService();
    await service.submit("user_a", request({ about: "spec" }));
    await service.submit("user_a", request());
    expect((await service.list("user_a", { about: "spec" })).items).toHaveLength(1);
  });
});

describe("lifecycle", () => {
  it("never moves a request out of a final status", async () => {
    const { service } = makeService();
    const { requestId } = await service.submit("user_a", request());
    await service.transition(requestId, { status: "declined", message: "Out of scope." });
    expect(await reason(service.transition(requestId, { status: "planned" }))).toBe("terminal_status");
  });

  it("allows skipping ahead but not going back", async () => {
    const { service } = makeService();
    const { requestId } = await service.submit("user_a", request());
    await service.transition(requestId, { status: "building" });
    expect(await reason(service.transition(requestId, { status: "triaged" }))).toBe("invalid_transition");
  });

  it("requires a resolution to ship and a message to decline or ask for info", async () => {
    const { service } = makeService();
    const { requestId } = await service.submit("user_a", request());
    expect(await reason(service.transition(requestId, { status: "shipped" }))).toBe("invalid_params");
    expect(await reason(service.transition(requestId, { status: "declined" }))).toBe("invalid_params");
    expect(await reason(service.transition(requestId, { status: "needs_info" }))).toBe("invalid_params");
  });

  it("lets only the submitter withdraw, and only before a final status", async () => {
    const { service } = makeService();
    const { requestId } = await service.submit("user_a", request());
    expect(await reason(service.withdraw("user_b", requestId))).toBe("not_found");
    expect((await service.withdraw("user_a", requestId)).status).toBe("withdrawn");
    expect(await reason(service.withdraw("user_a", requestId))).toBe("terminal_status");
    expect(await reason(service.transition(requestId, { status: "planned" }))).toBe("terminal_status");
  });

  it("counts demand by distinct principal when merging duplicates", async () => {
    const { service } = makeService();
    const a = await service.submit("user_a", request());
    const b = await service.submit("user_b", request());
    const a2 = await service.submit("user_a", request());
    await service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId });
    await service.transition(a2.requestId, { status: "duplicate", duplicateOf: a.requestId });
    expect((await service.get("user_a", a.requestId)).demand).toBe(2);
    const dup = await service.get("user_b", b.requestId);
    expect(dup.duplicateOf).toBe(a.requestId);
    expect(dup.title).not.toContain("user_a");
  });
});

describe("inbox filters", () => {
  it("checks a caller's list filters before they reach the store", async () => {
    const { service } = makeService();
    await service.submit("user_a", request());
    for (const bad of [
      { status: "received" },
      { status: ["nope"] },
      { updatedSince: "yesterday" },
      { about: "other" },
      { limit: "5" },
      { cursor: 5 },
    ]) {
      await expect(service.list("user_a", bad), JSON.stringify(bad)).rejects.toMatchObject({ reason: "invalid_params" });
    }
    expect((await service.list("user_a", { status: ["received", "received"], limit: 5 })).items).toHaveLength(1);
    // Keys the SEP does not define are dropped, not passed to the store.
    await service.submit("user_b", request({ idempotencyKey: "other" }));
    expect((await service.list("user_a", { principal: "user_b", order: "created", future: 1 })).items).toHaveLength(1);
  });
});

describe("merging duplicates without a transaction", () => {
  it("repairs a merge whose last write failed when the same transition is sent again", async () => {
    const { service, store } = makeService();
    const a = await service.submit("user_a", request({ idempotencyKey: "a" }));
    const b = await service.submit("user_b", request({ idempotencyKey: "b" }));
    // The survivor's last write (its demand) fails once.
    const update = store.update.bind(store);
    let writes = 0;
    store.update = async (record, expected) => {
      if (record.requestId === a.requestId && ++writes === 2) throw new Error("store down");
      return update(record, expected);
    };
    await expect(service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId })).rejects.toThrow("store down");
    expect((await store.get(b.requestId))?.status).toBe("duplicate");
    expect((await store.get(a.requestId))?.demandFrom).toEqual(["user_a"]);

    await service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId });
    const survivor = await store.get(a.requestId);
    expect(survivor?.demandFrom).toEqual(["user_a", "user_b"]);
    expect(survivor?.duplicates).toEqual([b.requestId]);
    // And the duplicate still hears of the survivor's outcome.
    await service.transition(a.requestId, { status: "triaged" });
    expect((await store.get(b.requestId))?.original?.status).toBe("triaged");
  });

  it("finishes a merge on retry after the survivor was merged on, and updates the request's own duplicates", async () => {
    const { service, store } = makeService();
    const r = await service.submit("user_r", request({ idempotencyKey: "r" }));
    const t = await service.submit("user_t", request({ idempotencyKey: "t" }));
    const s = await service.submit("user_s", request({ idempotencyKey: "s" }));
    const c = await service.submit("user_c", request({ idempotencyKey: "c" }));
    await service.transition(t.requestId, { status: "duplicate", duplicateOf: r.requestId });
    // R's merge into S fails after R is marked: S's second write fails once.
    const update = store.update.bind(store);
    let writes = 0;
    store.update = async (record, expected) => {
      if (record.requestId === s.requestId && ++writes === 2) throw new Error("store down");
      return update(record, expected);
    };
    await expect(service.transition(r.requestId, { status: "duplicate", duplicateOf: s.requestId })).rejects.toThrow("store down");
    // S is merged on into C before the retry.
    await service.transition(s.requestId, { status: "duplicate", duplicateOf: c.requestId });
    await service.transition(c.requestId, { status: "triaged" });
    await service.transition(r.requestId, { status: "duplicate", duplicateOf: s.requestId });
    const live = await store.get(c.requestId);
    expect([...live!.demandFrom].sort()).toEqual(["user_c", "user_r", "user_s", "user_t"]);
    expect((await store.get(r.requestId))?.original?.status).toBe("triaged");
    expect((await store.get(t.requestId))?.original?.status).toBe("triaged");
    // A merge of an already merged request into something else is still refused.
    const other = await service.submit("user_o", request({ idempotencyKey: "o" }));
    await expect(service.transition(r.requestId, { status: "duplicate", duplicateOf: other.requestId })).rejects.toMatchObject({ reason: "terminal_status" });
  });

  it("keeps the survivor's list when the same merge is sent twice at once", async () => {
    const { service, store } = makeService();
    const a = await service.submit("user_a", request({ idempotencyKey: "a" }));
    const b = await service.submit("user_b", request({ idempotencyKey: "b" }));
    const results = await Promise.allSettled([
      service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId }),
      service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId }),
    ]);
    expect(results.every((x) => x.status === "fulfilled")).toBe(true);
    expect((await store.get(a.requestId))?.duplicates).toEqual([b.requestId]);
    await service.transition(a.requestId, { status: "triaged" });
    expect((await store.get(b.requestId))?.original?.status).toBe("triaged");
  });

  it("does not give a survivor's outcome to a request left listed by a merge that never finished", async () => {
    const { service, store } = makeService();
    const a = await service.submit("user_a", request({ idempotencyKey: "a" }));
    const b = await service.submit("user_b", request({ idempotencyKey: "b" }));
    const c = await service.submit("user_c", request({ idempotencyKey: "c" }));
    // A is left on B's list, as if A into B failed and the cleanup failed too.
    const listed = (await store.get(b.requestId))!;
    await store.update({ ...listed, duplicates: [a.requestId], revision: listed.revision + 1 }, listed.revision);
    await service.transition(a.requestId, { status: "duplicate", duplicateOf: c.requestId });
    await service.transition(b.requestId, { status: "declined", message: "No." });
    expect((await store.get(a.requestId))?.original?.status).toBe("received");
    expect((await store.get(a.requestId))?.duplicateOf).toBe(c.requestId);
  });

  it("passes the outcome down a chain of merges of any length", async () => {
    const { service, store } = makeService();
    const ids: string[] = [];
    for (let i = 0; i < 13; i += 1) ids.push((await service.submit(`user_${i}`, request({ idempotencyKey: `k${i}` }))).requestId);
    for (let i = 0; i < 12; i += 1) await service.transition(ids[i]!, { status: "duplicate", duplicateOf: ids[i + 1]! });
    await service.transition(ids[12]!, { status: "triaged" });
    for (let i = 0; i < 12; i += 1) expect((await store.get(ids[i]!))?.original?.status, ids[i]).toBe("triaged");
  });

  it("allows the reverse merge after a merge that failed left a claim behind", async () => {
    const { service, store } = makeService();
    const a = await service.submit("user_a", request({ idempotencyKey: "a" }));
    const b = await service.submit("user_b", request({ idempotencyKey: "b" }));
    // B lists A, as if A into B failed and the cleanup failed too.
    const listed = (await store.get(b.requestId))!;
    await store.update({ ...listed, duplicates: [a.requestId], revision: listed.revision + 1 }, listed.revision);
    await service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId });
    expect((await store.get(b.requestId))?.duplicateOf).toBe(a.requestId);
    expect((await store.get(a.requestId))?.status).toBe("received");
  });

  it("does not finish a repeated merge that a circle undid", async () => {
    const { service, store } = makeService();
    const a = await service.submit("user_a", request({ idempotencyKey: "a" }));
    const b = await service.submit("user_b", request({ idempotencyKey: "b" }));
    await Promise.allSettled([
      service.transition(a.requestId, { status: "duplicate", duplicateOf: b.requestId }),
      service.transition(a.requestId, { status: "duplicate", duplicateOf: b.requestId }),
      service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId }),
    ]);
    const ra = (await store.get(a.requestId))!;
    const rb = (await store.get(b.requestId))!;
    // Whatever survived, demand only came from a request that really is a duplicate.
    if (ra.status !== "duplicate") expect(rb.demandFrom.includes("user_a")).toBe(false);
    if (rb.status !== "duplicate") expect(ra.demandFrom.includes("user_b")).toBe(false);
    expect([ra.status, rb.status].filter((x) => x === "duplicate").length).toBeLessThanOrEqual(1);
  });

  it("leaves a survivor when merges run at once in a circle", async () => {
    const { service, store } = makeService();
    const ids = [];
    for (const k of ["a", "b", "c"]) ids.push((await service.submit(`user_${k}`, request({ idempotencyKey: k }))).requestId);
    await Promise.allSettled([
      service.transition(ids[0]!, { status: "duplicate", duplicateOf: ids[1]! }),
      service.transition(ids[1]!, { status: "duplicate", duplicateOf: ids[2]! }),
      service.transition(ids[2]!, { status: "duplicate", duplicateOf: ids[0]! }),
    ]);
    const statuses = await Promise.all(ids.map(async (id) => (await store.get(id))?.status));
    expect(statuses.filter((x) => x !== "duplicate").length).toBeGreaterThan(0);
  });

  it("refuses a reciprocal merge instead of leaving no survivor", async () => {
    const { service, store } = makeService();
    const a = await service.submit("user_a", request({ idempotencyKey: "a" }));
    const b = await service.submit("user_b", request({ idempotencyKey: "b" }));
    const results = await Promise.allSettled([
      service.transition(a.requestId, { status: "duplicate", duplicateOf: b.requestId }),
      service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId }),
    ]);
    const statuses = [(await store.get(a.requestId))?.status, (await store.get(b.requestId))?.status];
    expect(statuses.filter((x) => x === "duplicate").length).toBeLessThanOrEqual(1);
    expect(results.some((r) => r.status === "rejected")).toBe(true);
  });

  it("leaves the survivor as it was when the mark is refused", async () => {
    const { service, store } = makeService();
    const a = await service.submit("user_a", request({ idempotencyKey: "a" }));
    const b = await service.submit("user_b", request({ idempotencyKey: "b" }));
    await store.update({ ...(await store.get(b.requestId))!, status: "declined", revision: 99 }, (await store.get(b.requestId))!.revision);
    await expect(service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId })).rejects.toThrow();
    expect((await store.get(a.requestId))?.duplicates).toBeUndefined();
  });
});

describe("confirm", () => {
  it("only confirms a shipped request, and only for its submitter", async () => {
    const { service } = makeService();
    const { requestId } = await service.submit("user_a", request());
    expect(await reason(service.confirm("user_a", { requestId, outcome: "pass" }))).toBe("not_shipped");
    await service.transition(requestId, { status: "shipped", resolution: shippedResolution });
    expect(await reason(service.confirm("user_b", { requestId, outcome: "pass" }))).toBe("not_found");
  });

  it("keeps the latest confirmation and the earlier ones, and records adoption", async () => {
    const { service, store, advance } = makeService();
    const tests = [{ call: { method: "tools/call", params: { name: "list_things", arguments: { owner: "o_1" } } } }];
    const { requestId } = await service.submit("user_a", request({ acceptanceTests: tests }));
    await service.transition(requestId, { status: "shipped", resolution: shippedResolution });
    await service.confirm("user_a", { requestId, outcome: "fail", tests: [{ index: 0, outcome: "fail" }] });
    advance(3_600_000);
    const status = await service.confirm("user_a", { requestId, outcome: "pass", adopted: true });
    expect(status.confirmation).toMatchObject({ outcome: "pass", adopted: true });
    const record = await store.get(requestId);
    expect(record?.confirmations.map((c) => c.outcome)).toEqual(["fail", "pass"]);
    expect(record?.stages.adopted).toBeDefined();
    expect(await reason(service.confirm("user_a", { requestId, outcome: "pass", tests: [{ index: 3, outcome: "pass" }] }))).toBe(
      "invalid_params",
    );
  });
});

describe("recordStage", () => {
  it("records build stages without raising an update", async () => {
    const { service, store } = makeService();
    const { requestId } = await service.submit("user_a", request());
    await service.recordStage(requestId, "approved", "2026-01-05T13:00:00.000Z", { approximate: true });
    await service.recordStage(requestId, "built", "2026-01-05T14:00:00.000Z");
    const record = await store.get(requestId);
    expect(record?.stages).toMatchObject({ approved: "2026-01-05T13:00:00.000Z", built: "2026-01-05T14:00:00.000Z" });
    expect(record?.approximate).toEqual(["approved"]);
    expect(await service.pendingUpdates("user_a")).toBe(0);
  });
});

describe("concurrency and edge cases", () => {
  it("returns the first answer for a repeated key even after the request moves on", async () => {
    const { service } = makeService();
    const first = await service.submit("user_a", request({ idempotencyKey: "k" }));
    await service.transition(first.requestId, { status: "triaged" });
    // The original result, marked as a replay so the caller knows to read the current status.
    expect(await service.submit("user_a", request({ idempotencyKey: "k" }))).toEqual({ ...first, replayed: true });
    expect((await service.get("user_a", first.requestId)).status).toBe("triaged");
  });

  it("keeps a status change made between another writer's read and write", async () => {
    const { service, store } = makeService();
    const { requestId } = await service.submit("user_a", request());
    await service.transition(requestId, { status: "shipped", resolution: shippedResolution });
    // A stale copy, read before the update was seen, cannot overwrite the newer record.
    const stale = await store.get(requestId);
    await service.list("user_a", {});
    expect(await store.update({ ...stale!, unread: true, revision: stale!.revision + 1 }, stale!.revision)).toBe(false);
    const after = await store.get(requestId);
    expect(after?.unread).toBe(false);
    expect(after?.pickedUp).toBe(true);
    expect(after?.status).toBe("shipped");
  });

  it("sets updatedAt to now even when a stage is back-dated", async () => {
    const { service, store, advance, nowIso } = makeService();
    const { requestId } = await service.submit("user_a", request());
    advance(60_000);
    await service.transition(requestId, {
      status: "shipped",
      resolution: shippedResolution,
      at: "2026-01-01T00:00:00.000Z",
    });
    const record = await store.get(requestId);
    expect(record?.updatedAt).toBe(nowIso());
    expect(record?.stages.live).toBe("2026-01-01T00:00:00.000Z");
  });

  it("refuses a transition time that is not a date", async () => {
    const { service } = makeService();
    const { requestId } = await service.submit("user_a", request());
    expect(await reason(service.transition(requestId, { status: "triaged", at: "soon" }))).toBe("invalid_params");
  });

  it("gives a shared credential no scorecard, withdraw, or confirm", async () => {
    const { service } = makeService({ isSharedCredential: (p) => p === "shared" });
    const { requestId } = await service.submit("shared", request());
    expect(await reason(service.scorecard("shared"))).toBe("shared_credential");
    expect(await reason(service.withdraw("shared", requestId))).toBe("shared_credential");
    expect(await reason(service.confirm("shared", { requestId, outcome: "pass" }))).toBe("shared_credential");
  });

  it("follows a duplicate chain to the open request and refuses a closed one", async () => {
    const { service, store } = makeService();
    const a = await service.submit("user_a", request());
    const b = await service.submit("user_b", request());
    const c = await service.submit("user_c", request());
    await service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId });
    await service.transition(c.requestId, { status: "duplicate", duplicateOf: b.requestId });
    expect((await store.get(c.requestId))?.duplicateOf).toBe(a.requestId);
    expect((await store.get(a.requestId))?.demandFrom).toEqual(["user_a", "user_b", "user_c"]);

    const d = await service.submit("user_d", request());
    const e = await service.submit("user_e", request());
    await service.transition(d.requestId, { status: "declined", message: "Out of scope." });
    expect(await reason(service.transition(e.requestId, { status: "duplicate", duplicateOf: d.requestId }))).toBe(
      "terminal_status",
    );
  });

  it("marks a request duplicate from any open status, never from a final one", async () => {
    const { service } = makeService();
    const a = await service.submit("user_a", request());
    const b = await service.submit("user_b", request());
    const c = await service.submit("user_c", request());
    await service.transition(b.requestId, { status: "triaged" });
    await service.transition(b.requestId, { status: "planned" });
    expect((await service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId })).status).toBe("duplicate");
    await service.transition(c.requestId, { status: "declined", message: "No." });
    expect(await reason(service.transition(c.requestId, { status: "duplicate", duplicateOf: a.requestId }))).toBe("terminal_status");
  });

  it("shows a duplicate's requester the original's outcome, with an update, and lets it confirm once the original ships", async () => {
    const { service } = makeService();
    const a = await service.submit("user_a", request({ title: "The original, by user a" }));
    const b = await service.submit("user_b", request());
    const c = await service.submit("user_c", request());
    await service.transition(c.requestId, { status: "duplicate", duplicateOf: b.requestId });
    await service.transition(a.requestId, { status: "triaged" });
    // b, which already carries c, is merged into a: c now follows a too.
    await service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId });
    for (const [who, id] of [["user_b", b.requestId], ["user_c", c.requestId]] as const) {
      const dup = await service.get(who, id);
      expect(dup.status).toBe("duplicate");
      expect(dup.original).toMatchObject({ status: "triaged" });
      expect(JSON.stringify(dup)).not.toContain("The original");
      expect(JSON.stringify(dup)).not.toContain("user_a");
    }
    expect(await reason(service.confirm("user_b", { requestId: b.requestId, outcome: "pass" }))).toBe("not_shipped");

    await service.transition(a.requestId, { status: "shipped", resolution: shippedResolution, version: "1.4.0" });
    expect(await service.pendingUpdates("user_b")).toBe(1);
    expect(await service.pendingUpdates("user_c")).toBe(1);
    const [listed] = (await service.list("user_c")).items;
    expect(listed!.original).toMatchObject({ status: "shipped", version: "1.4.0", resolution: shippedResolution });
    expect(await service.pendingUpdates("user_c")).toBe(0);
    const confirmed = await service.confirm("user_b", { requestId: b.requestId, outcome: "pass", evidence: "observed" });
    expect(confirmed.confirmation).toMatchObject({ outcome: "pass", evidence: "observed" });
  });

  it("waits for a relationship lookup that reads a database, once per principal, and counts a failed lookup as unknown", async () => {
    const asked: string[] = [];
    const roles: Record<string, "operator_controlled" | "independently_controlled"> = { admin_1: "operator_controlled", user_a: "independently_controlled" };
    const { service } = makeService({
      requesterRelationship: async (p) => {
        asked.push(p);
        await new Promise((r) => setTimeout(r, 1));
        const role = roles[p];
        if (!role) throw new Error("database down");
        return role;
      },
    });
    for (const who of ["admin_1", "admin_1", "user_a", "user_b"]) {
      const { requestId } = await service.submit(who, request());
      await service.transition(requestId, { status: "shipped", resolution: shippedResolution });
      await service.confirm(who, { requestId, outcome: "pass" });
    }
    const card = await service.serverScorecard();
    expect(card.confirmations.byRelationship).toEqual({
      operator_controlled: { pass: 2, fail: 0 },
      independently_controlled: { pass: 1, fail: 0 },
      unknown: { pass: 1, fail: 0 },
    });
    expect(asked.sort()).toEqual(["admin_1", "user_a", "user_b"]);
  });
});
