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
    const mine = request({ idempotencyKey: "shared-key-6f1e2d3c4b5a69788796a5b4c3d2e1f0" });
    const first = await service.submit(null, mine);
    expect(await service.submit(null, mine)).toMatchObject({ requestId: first.requestId, ticket: first.ticket, replayed: true });
    // Another anonymous caller who happens to use, or guesses, the same key gets no ticket.
    const other = request({ idempotencyKey: "shared-key-6f1e2d3c4b5a69788796a5b4c3d2e1f0", title: "A different request entirely" });
    expect(await reason(service.submit(null, other))).toBe("invalid_params");
    expect((await service.listAll()).items).toHaveLength(1);
    // The same words about a different target, or with different tests, is a different request.
    const base = { kind: "bug", title: "Same words", description: "Same description.", idempotencyKey: "k2-6f1e2d3c4b5a69788796a5b4c3d2e1f0" };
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
    const filed = request({ idempotencyKey: "older-6f1e2d3c4b5a69788796a5b4c3d2e1f0", target: { type: "extension", name: "Agent Change Requests" } });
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
    const chosen = request({ idempotencyKey: "chosen-6f1e2d3c4b5a69788796a5b4c3d2e1f0", about: "app", target: { type: "extension", name: "com.example/change-requests" } });
    const first = await service.submit(null, chosen);
    const { about: _about, ...withoutAbout } = chosen as Record<string, unknown>;
    expect(await reason(service.submit(null, withoutAbout as typeof chosen))).toBe("invalid_params");
    expect(await service.submit(null, chosen)).toMatchObject({ ticket: first.ticket, replayed: true });
  });

  it("checks a retry that loses a race to store the same key, too", async () => {
    const { service, store } = makeService({ anonymous: true });
    const first = await service.submit(null, request({ idempotencyKey: "raced-6f1e2d3c4b5a69788796a5b4c3d2e1f0" }));
    // The second caller's lookup finds nothing yet, then its insert meets the stored row.
    let lookups = 0;
    const find = store.findByIdempotencyKey.bind(store);
    store.findByIdempotencyKey = async (who, key) => (lookups++ === 0 ? null : find(who, key));
    expect(await reason(service.submit(null, request({ idempotencyKey: "raced-6f1e2d3c4b5a69788796a5b4c3d2e1f0", title: "Someone else's request" })))).toBe("invalid_params");
    lookups = 0;
    expect(await service.submit(null, request({ idempotencyKey: "raced-6f1e2d3c4b5a69788796a5b4c3d2e1f0" }))).toMatchObject({ ticket: first.ticket, replayed: true });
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

describe("merging duplicates", () => {
  function withoutLinkStep(store: { linkDuplicate?: unknown; duplicatesOf?: unknown }) {
    // A store of an operator's own, without the optional merge methods.
    store.linkDuplicate = undefined;
    store.duplicatesOf = undefined;
  }

  for (const variant of ["with linkDuplicate", "without linkDuplicate"] as const) {
    describe(variant, () => {
      const setup = () => {
        const made = makeService();
        if (variant === "without linkDuplicate") withoutLinkStep(made.store as never);
        return made;
      };

      it("counts demand through the links and passes the outcome down a chain of any length", async () => {
        const { service } = setup();
        const ids: string[] = [];
        for (let i = 0; i < 13; i += 1) ids.push((await service.submit(`user_${i % 5}`, request({ idempotencyKey: `k${i}` }))).requestId);
        for (let i = 0; i < 12; i += 1) await service.transition(ids[i]!, { status: "duplicate", duplicateOf: ids[i + 1]! });
        await service.transition(ids[12]!, { status: "triaged" });
        expect((await service.statusOf(ids[12]!)).demand).toBe(5);
        for (let i = 0; i < 12; i += 1) expect((await service.statusOf(ids[i]!)).original?.status, ids[i]).toBe("triaged");
        expect(await service.pendingUpdates("user_0")).toBeGreaterThan(0);
      });

      it("refuses a reciprocal merge instead of leaving no survivor", async () => {
        const { service, store } = setup();
        const a = await service.submit("user_a", request({ idempotencyKey: "a" }));
        const b = await service.submit("user_b", request({ idempotencyKey: "b" }));
        const results = await Promise.allSettled([
          service.transition(a.requestId, { status: "duplicate", duplicateOf: b.requestId }),
          service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId }),
        ]);
        const statuses = [(await store.get(a.requestId))?.status, (await store.get(b.requestId))?.status];
        expect(statuses.filter((x) => x === "duplicate").length).toBeLessThanOrEqual(1);
        expect(results.some((r) => r.status === "rejected")).toBe(true);
        expect((await service.findBrokenMerges()).circles).toEqual([]);
      });

      it("leaves a survivor when merges run at once in a circle", async () => {
        const { service, store } = setup();
        const ids: string[] = [];
        for (const k of ["a", "b", "c"]) ids.push((await service.submit(`user_${k}`, request({ idempotencyKey: k }))).requestId);
        await Promise.allSettled([
          service.transition(ids[0]!, { status: "duplicate", duplicateOf: ids[1]! }),
          service.transition(ids[1]!, { status: "duplicate", duplicateOf: ids[2]! }),
          service.transition(ids[2]!, { status: "duplicate", duplicateOf: ids[0]! }),
        ]);
        const statuses = await Promise.all(ids.map(async (id) => (await store.get(id))?.status));
        expect(statuses.filter((x) => x !== "duplicate").length).toBeGreaterThan(0);
        expect((await service.findBrokenMerges()).circles).toEqual([]);
      });

      it("ends the same merge sent twice at once as one merge", async () => {
        const { service } = setup();
        const a = await service.submit("user_a", request({ idempotencyKey: "a" }));
        const b = await service.submit("user_b", request({ idempotencyKey: "b" }));
        const results = await Promise.allSettled([
          service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId }),
          service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId }),
        ]);
        expect(results.every((x) => x.status === "fulfilled")).toBe(true);
        expect((await service.statusOf(a.requestId)).demand).toBe(2);
        await service.transition(a.requestId, { status: "triaged" });
        expect((await service.statusOf(b.requestId)).original?.status).toBe("triaged");
      });
    });
  }

  it("lets the same merge be sent again after the survivor was merged on, and refuses any other", async () => {
    const { service } = makeService();
    const r = await service.submit("user_r", request({ idempotencyKey: "r" }));
    const s = await service.submit("user_s", request({ idempotencyKey: "s" }));
    const c = await service.submit("user_c", request({ idempotencyKey: "c" }));
    await service.transition(r.requestId, { status: "duplicate", duplicateOf: s.requestId });
    await service.transition(s.requestId, { status: "duplicate", duplicateOf: c.requestId });
    expect((await service.transition(r.requestId, { status: "duplicate", duplicateOf: s.requestId })).duplicateOf).toBe(s.requestId);
    expect((await service.transition(r.requestId, { status: "duplicate", duplicateOf: c.requestId })).duplicateOf).toBe(s.requestId);
    expect((await service.statusOf(c.requestId)).demand).toBe(3);
    const other = await service.submit("user_o", request({ idempotencyKey: "o" }));
    expect(await reason(service.transition(r.requestId, { status: "duplicate", duplicateOf: other.requestId }))).toBe("terminal_status");
  });

  it("tries the inbox updates again when the same merge is sent again", async () => {
    const { service, store } = makeService();
    const a = await service.submit("user_a", request({ idempotencyKey: "a" }));
    const b = await service.submit("user_b", request({ idempotencyKey: "b" }));
    const c = await service.submit("user_c", request({ idempotencyKey: "c" }));
    await service.transition(c.requestId, { status: "duplicate", duplicateOf: b.requestId });
    await service.list("user_c");
    const update = store.update.bind(store);
    let fail = true;
    store.update = async (record, expected) => {
      if (record.requestId === c.requestId && fail) {
        fail = false;
        throw new Error("store down");
      }
      return update(record, expected);
    };
    // A missed notice does not fail the merge.
    expect((await service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId })).status).toBe("duplicate");
    // The outcome is right even before the update reaches c.
    expect((await service.statusOf(c.requestId)).original?.status).toBe("received");
    expect(await service.pendingUpdates("user_c")).toBe(0);
    await service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId });
    expect(await service.pendingUpdates("user_c")).toBe(1);
  });

  it("counts the same demand on an inbox page that holds a survivor and its duplicate", async () => {
    const { service } = makeService();
    const s = await service.submit("user_x", request({ idempotencyKey: "s" }));
    const d = await service.submit("user_x", request({ idempotencyKey: "d" }));
    const e = await service.submit("user_y", request({ idempotencyKey: "e" }));
    await service.transition(e.requestId, { status: "duplicate", duplicateOf: d.requestId });
    await service.transition(d.requestId, { status: "duplicate", duplicateOf: s.requestId });
    const page = await service.list("user_x");
    expect(page.items.find((i) => i.requestId === s.requestId)?.demand).toBe(2);
    expect((await service.get("user_x", s.requestId)).demand).toBe(2);
  });

  it("leaves an inbox update in place when reading the links fails", async () => {
    const { service, store } = makeService();
    const a = await service.submit("user_a", request({ idempotencyKey: "a" }));
    const b = await service.submit("user_b", request({ idempotencyKey: "b" }));
    await service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId });
    expect(await service.pendingUpdates("user_b")).toBe(1);
    const duplicatesOf = store.duplicatesOf.bind(store);
    store.duplicatesOf = async () => {
      throw new Error("store down");
    };
    await expect(service.list("user_b")).rejects.toThrow("store down");
    await expect(service.get("user_b", b.requestId)).rejects.toThrow("store down");
    expect(await service.pendingUpdates("user_b")).toBe(1);
    store.duplicatesOf = duplicatesOf;
    expect((await service.list("user_b")).items[0]?.original?.status).toBe("received");
    expect(await service.pendingUpdates("user_b")).toBe(0);
  });

  it("leaves an update for the next read when the request changes during an inbox read", async () => {
    const { service, store } = makeService();
    const a = await service.submit("user_a", request({ idempotencyKey: "a" }));
    const b = await service.submit("user_b", request({ idempotencyKey: "b" }));
    await service.transition(b.requestId, { status: "triaged" });
    await service.transition(a.requestId, { status: "shipped", resolution: shippedResolution });
    // b is merged after its links were read, before its update is cleared.
    const duplicatesOf = store.duplicatesOf.bind(store);
    store.duplicatesOf = async (ids) => {
      store.duplicatesOf = duplicatesOf;
      await service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId });
      return duplicatesOf(ids);
    };
    expect((await service.get("user_b", b.requestId)).status).toBe("triaged");
    expect(await service.pendingUpdates("user_b")).toBe(1);
    expect((await service.get("user_b", b.requestId)).original?.status).toBe("shipped");
    expect(await service.pendingUpdates("user_b")).toBe(0);
  });

  it("sends status_changed again when the same merge is sent again", async () => {
    const { service, events } = makeService();
    const a = await service.submit("user_a", request({ idempotencyKey: "a" }));
    const b = await service.submit("user_b", request({ idempotencyKey: "b" }));
    await service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId });
    await service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId });
    const merged = events.filter((e) => (e as { type?: string; requestId?: string }).type === "status_changed" && (e as { requestId?: string }).requestId === b.requestId);
    expect(merged).toHaveLength(2);
  });

  it("without linkDuplicate, takes the mark back when the survivor was declined meanwhile", async () => {
    const { service, store } = makeService();
    (store as { linkDuplicate?: unknown }).linkDuplicate = undefined;
    const a = await service.submit("user_a", request({ idempotencyKey: "a" }));
    const b = await service.submit("user_b", request({ idempotencyKey: "b" }));
    const update = store.update.bind(store);
    store.update = async (record, expected) => {
      const ok = await update(record, expected);
      if (ok && record.requestId === b.requestId && record.status === "duplicate") {
        const sur = (await store.get(a.requestId))!;
        await update({ ...sur, status: "declined", message: "No.", revision: sur.revision + 1 }, sur.revision);
      }
      return ok;
    };
    expect(await reason(service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId }))).toBe("terminal_status");
    expect((await store.get(b.requestId))?.status).toBe("received");
    expect((await store.get(b.requestId))?.duplicateOf).toBeUndefined();
  });

  it("never shows a stale outcome kept by an earlier version", async () => {
    const { service, store } = makeService();
    const a = await service.submit("user_a", request({ idempotencyKey: "a" }));
    const b = await service.submit("user_b", request({ idempotencyKey: "b" }));
    await service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId });
    await service.transition(a.requestId, { status: "shipped", resolution: shippedResolution });
    // A copy left by 0.25 that says otherwise, and lists that no longer count.
    const dup = (await store.get(b.requestId))!;
    await store.update({ ...dup, original: { status: "received", updatedAt: dup.updatedAt }, revision: dup.revision + 1 }, dup.revision);
    const sur = (await store.get(a.requestId))!;
    await store.update({ ...sur, demandFrom: ["user_a", "user_x", "user_y"], duplicates: ["crq_gone"], revision: sur.revision + 1 }, sur.revision);
    expect((await service.get("user_b", b.requestId)).original?.status).toBe("shipped");
    expect((await service.statusOf(a.requestId)).demand).toBe(2);
    expect((await service.confirm("user_b", { requestId: b.requestId, outcome: "pass" })).status).toBe("duplicate");
  });

  it("leaves the survivor as it was when the mark is refused", async () => {
    const { service, store } = makeService();
    const a = await service.submit("user_a", request({ idempotencyKey: "a" }));
    const b = await service.submit("user_b", request({ idempotencyKey: "b" }));
    const before = (await store.get(a.requestId))!;
    await service.transition(b.requestId, { status: "declined", message: "No." });
    await expect(service.transition(b.requestId, { status: "duplicate", duplicateOf: a.requestId })).rejects.toThrow();
    expect(await store.get(a.requestId)).toEqual(before);
  });

  it("reports circles and broken chains left by earlier versions", async () => {
    const { service, store } = makeService();
    const ids: string[] = [];
    for (const k of ["a", "b", "c", "d"]) ids.push((await service.submit(`user_${k}`, request({ idempotencyKey: k }))).requestId);
    const mark = async (id: string, to: string) => {
      const r = (await store.get(id))!;
      await store.update({ ...r, status: "duplicate", duplicateOf: to, revision: r.revision + 1 }, r.revision);
    };
    await mark(ids[0]!, ids[1]!);
    await mark(ids[1]!, ids[0]!);
    await mark(ids[2]!, "crq_missing");
    await mark(ids[3]!, ids[2]!);
    // And one whose chain runs into the circle, found before the circle is.
    const e = (await service.submit("user_e", request({ idempotencyKey: "e" }))).requestId;
    await mark(e, ids[0]!);
    const tail = (await service.submit("user_t", request({ idempotencyKey: "t" }))).requestId;
    const late = (await service.submit("user_l", request({ idempotencyKey: "l" }))).requestId;
    const lateB = (await service.submit("user_m", request({ idempotencyKey: "m" }))).requestId;
    await mark(tail, late);
    await mark(late, lateB);
    await mark(lateB, late);
    const broken = await service.findBrokenMerges();
    expect(broken.circles.map((c) => [...c].sort()).sort()).toEqual([[ids[0], ids[1]].sort(), [late, lateB].sort()].sort());
    expect([...broken.dangling].sort()).toEqual([ids[2], ids[3], e, tail].sort());
    // A duplicate in a circle has no original to show, and its merge is not repeated forever.
    expect((await service.statusOf(ids[0]!)).original).toBeUndefined();
  });

  it("lists duplicates of a chain longer than a read follows, and flattens the chain", async () => {
    const { service, store } = makeService({ dailyCap: 0 });
    const ids: string[] = [];
    for (let i = 0; i < 1003; i += 1) ids.push((await service.submit(`user_${i % 7}`, request({ idempotencyKey: `long-${i}` }))).requestId);
    // Written to the store directly, as two long chains merged at their ends would leave it.
    for (let i = 0; i < 1002; i += 1) {
      const r = (await store.get(ids[i]!))!;
      await store.update({ ...r, status: "duplicate", duplicateOf: ids[i + 1]!, revision: r.revision + 1 }, r.revision);
    }
    const end = ids[1002]!;
    await service.transition(end, { status: "shipped", resolution: { availability: "all" } });
    // 1,002 and 1,001 links from the end: no original. 1,000 links: read as before.
    expect((await service.statusOf(ids[0]!)).original).toBeUndefined();
    expect((await service.statusOf(ids[2]!)).original?.status).toBe("shipped");
    const before = await service.findBrokenMerges();
    expect(before).toMatchObject({ circles: [], dangling: [] });
    expect([...before.overLimit].sort()).toEqual([ids[0], ids[1]].sort());

    expect(await service.flattenMerges()).toEqual({ flattened: 1001 });
    expect((await service.findBrokenMerges()).overLimit).toEqual([]);
    expect((await service.statusOf(ids[0]!)).original?.status).toBe("shipped");
    expect((await store.get(ids[0]!))!.duplicateOf).toBe(end);
    expect((await service.statusOf(end)).demand).toBe(7);
    // The deepest duplicate can be confirmed now.
    await service.list("user_0", {});
    expect((await service.confirm("user_0", { requestId: ids[0]!, outcome: "pass" })).confirmation?.outcome).toBe("pass");
    // Nothing left to do on a second run.
    expect(await service.flattenMerges()).toEqual({ flattened: 0 });
  }, 60_000);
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
    expect((await service.statusOf(a.requestId)).demand).toBe(3);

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

describe("markSeen: false", () => {
  it("reads the inbox and one request without clearing their updates", async () => {
    const { service } = makeService();
    const filed = await service.submit("user_a", request());
    await service.transition(filed.requestId, { status: "needs_info", message: "Which customer?" });
    expect(await service.pendingUpdates("user_a")).toBe(1);
    const page = await service.list("user_a", { markSeen: false });
    expect(page.items.map((s) => s.requestId)).toEqual([filed.requestId]);
    await service.get("user_a", filed.requestId, undefined, { markSeen: false });
    expect(await service.pendingUpdates("user_a")).toBe(1);
    await service.list("user_a", {});
    expect(await service.pendingUpdates("user_a")).toBe(0);
  });

  it("refuses a markSeen that is not true or false", async () => {
    const { service } = makeService();
    const filed = await service.submit("user_a", request());
    expect(await reason(service.list("user_a", { markSeen: "no" }))).toBe("invalid_params");
    expect(await reason(service.get("user_a", filed.requestId, undefined, { markSeen: 0 }))).toBe("invalid_params");
  });

  it("names the target of an open request in the inbox, so a later session can see it filed this gap", async () => {
    const { service } = makeService();
    const filed = await service.submit("user_a", request({ target: { type: "tool", name: "list_invoices" } }));
    const [open] = (await service.list("user_a", { markSeen: false })).items;
    expect(open?.target).toEqual({ type: "tool", name: "list_invoices" });
    expect(open?.description).toBeUndefined();
    await service.transition(filed.requestId, { status: "declined", message: "No." });
    const [closed] = (await service.list("user_a")).items;
    expect(closed?.target).toBeUndefined();
  });
});

describe("notices for a markSeen: false read", () => {
  it("leaves the reminder to confirm out and does not spend its cadence", async () => {
    const { service } = makeService();
    const filed = await service.submit("user_a", request());
    await service.transition(filed.requestId, { status: "shipped", resolution: shippedResolution, version: "1.2.0" });
    await service.list("user_a");
    expect((await service.notices("user_a", { quiet: true })).unconfirmed).toBe(0);
    expect((await service.notices("user_a")).unconfirmed).toBe(1);
  });
});
