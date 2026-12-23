import { describe, expect, it } from "vitest";
import {
  ChangeRequestsEndpointSink,
  GitHubIssueSink,
  issueBody,
  RelayCapError,
  UpstreamRejectedError,
  UpstreamRelay,
  type UpstreamRequest,
  type UpstreamSink,
  type UpstreamState,
} from "../src/upstream.js";
import { SPEC_VERSION } from "../src/types.js";
import { makeService, request } from "./helpers.js";

const EXT = "com.example/change-requests";
const OTHER = "com.example/another-extension";

const about = (name: string, title: string) =>
  request({ kind: "friction", title, description: "d", target: { type: "extension", name, component: "spec" } });

/** A sink whose answer per title can be set: forwarded, refused for good, or down. */
class ScriptedSink implements UpstreamSink {
  forwarded: string[] = [];
  tried: string[] = [];
  refuse = new Set<string>();
  down = false;
  async forward(req: UpstreamRequest) {
    this.tried.push(req.title);
    if (this.down) throw new Error("sink down");
    if (this.refuse.has(req.title)) throw new UpstreamRejectedError("refused");
    this.forwarded.push(req.title);
    return { ref: `ref-${this.forwarded.length}` };
  }
  async poll(): Promise<UpstreamState> {
    return { state: "open" };
  }
}

describe("forwardPending", () => {
  it("skips a request the sink refuses for good and forwards the ones after it", async () => {
    const { service } = makeService();
    const sink = new ScriptedSink();
    const errors: string[] = [];
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, onError: (e) => void errors.push((e as Error).name) });
    const old = await service.submit("user_a", about(EXT, "Old"));
    const young = await service.submit("user_a", about(EXT, "Young"));
    sink.refuse.add("Old");

    expect(await relay.forwardPending()).toEqual([young.requestId]);
    expect(errors).toEqual(["UpstreamRejectedError"]);
    // The refused one is not tried again on every run.
    sink.tried.length = 0;
    expect(await relay.forwardPending()).toEqual([]);
    expect(sink.tried).toEqual([]);
    expect((await service.recordOf(old.requestId)).upstream).toBeUndefined();
  });

  it("leaves a sink that is down for the rest of the run, and goes on with other sinks", async () => {
    const { service } = makeService();
    const down = new ScriptedSink();
    const up = new ScriptedSink();
    down.down = true;
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: down, [OTHER]: up } });
    await service.submit("user_a", about(EXT, "A1"));
    await service.submit("user_a", about(EXT, "A2"));
    const b = await service.submit("user_a", about(OTHER, "B1"));

    expect(await relay.forwardPending()).toEqual([b.requestId]);
    // One attempt at the sink that is down, not one per request.
    expect(down.tried).toHaveLength(1);
    down.down = false;
    expect(await relay.forwardPending()).toHaveLength(2);
  });

  it("goes on when the operator's onError throws", async () => {
    const { service } = makeService();
    const sink = new ScriptedSink();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, onError: () => { throw new Error("reporter down"); } });
    sink.refuse.add("Old");
    await service.submit("user_a", about(EXT, "Old"));
    const young = await service.submit("user_a", about(EXT, "Young"));
    expect(await relay.forwardPending()).toEqual([young.requestId]);
  });

  it("does not take a local failure as the sink being down", async () => {
    const { service } = makeService();
    const sink = new ScriptedSink();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink } });
    const a = await service.submit("user_a", about(EXT, "A"));
    const b = await service.submit("user_a", about(EXT, "B"));
    const original = service.claimRelay.bind(service);
    let failOnce = true;
    service.claimRelay = async (...args: Parameters<typeof original>) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("store busy");
      }
      return original(...args);
    };
    expect(await relay.forwardPending()).toHaveLength(1);
    expect(sink.tried).toHaveLength(1);
    expect([a.requestId, b.requestId]).toContain((await relay.forwardPending())[0]);
  });

  it("does not spend the daily cap on a local failure before the sink is called", async () => {
    const { service } = makeService();
    const sink = new ScriptedSink();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, maxPerDay: 2 });
    for (const t of ["A", "B", "C"]) await service.submit("user_a", about(EXT, t));
    const original = service.claimRelay.bind(service);
    service.claimRelay = async () => { throw new Error("store down"); };
    expect(await relay.forwardPending()).toEqual([]);
    service.claimRelay = original;
    expect(await relay.forwardPending()).toHaveLength(2);
  });

  it("stops the run when a forward that reached the sink cannot be recorded", async () => {
    const { service } = makeService();
    const sink = new ScriptedSink();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink } });
    for (const t of ["A", "B", "C"]) await service.submit("user_a", about(EXT, t));
    service.linkRelay = async () => { throw new Error("store read-only"); };
    expect(await relay.forwardPending()).toEqual([]);
    expect(sink.forwarded).toHaveLength(1);
  });

  it("stops the run on an unrecorded forward even when attach() started it", async () => {
    const { service, advance } = makeService();
    const forwarded: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const sink: UpstreamSink = {
      forward: async (req) => {
        if (req.title === "A") await gate;
        forwarded.push(req.title);
        return { ref: `ref-${req.title}` };
      },
      poll: async () => ({ state: "open" }),
    };
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink } });
    service.linkRelay = async () => { throw new Error("store read-only"); };
    const stop = relay.attach();
    await service.submit("user_a", about(EXT, "A"));
    stop();
    advance(60_000);
    await service.submit("user_a", about(EXT, "B"));
    // attach()'s forward of A is waiting at the sink when forwardPending() joins it.
    const run = relay.forwardPending();
    await new Promise((r) => setTimeout(r, 0));
    release();
    expect(await run).toEqual([]);
    expect(forwarded).toEqual(["A"]);
  });

  it("keeps the cap slot when a sink fails without refusing, since it may have filed the request", async () => {
    const { service } = makeService();
    const sink = new ScriptedSink();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, maxPerDay: 1 });
    sink.down = true;
    await service.submit("user_a", about(EXT, "A"));
    expect(await relay.forwardPending()).toEqual([]);
    sink.down = false;
    // The slot the failed forward took is still in use, so the retry waits for the day.
    expect(await relay.forwardPending()).toEqual([]);
    expect(sink.forwarded).toEqual([]);
  });

  it("writes no relay key once the day's cap is used", async () => {
    const { service } = makeService();
    const sink = new ScriptedSink();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, maxPerDay: 1 });
    await service.submit("user_a", about(EXT, "A"));
    expect(await relay.forwardPending()).toHaveLength(1);
    const b = await service.submit("user_a", about(EXT, "B"));
    let keys = 0;
    const original = service.relayKeyFor.bind(service);
    service.relayKeyFor = async (id: string) => {
      keys += 1;
      return original(id);
    };
    await expect(relay.forward(b.requestId)).rejects.toBeInstanceOf(RelayCapError);
    expect(keys).toBe(0);
  });

  it("does not spend the daily cap on forwards that failed", async () => {
    const { service } = makeService();
    const sink = new ScriptedSink();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, maxPerDay: 1 });
    sink.refuse.add("Refused");
    await service.submit("user_a", about(EXT, "Refused"));
    const ok = await service.submit("user_a", about(EXT, "Fine"));
    expect(await relay.forwardPending()).toEqual([ok.requestId]);
  });

  it("leaves a sink for the run after several refusals in a row, and tries refused requests again a day later", async () => {
    const { service, advance, nowIso } = makeService();
    const sink = new ScriptedSink();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, now: () => new Date(nowIso()) });
    for (const t of ["R1", "R2", "R3", "R4"]) {
      sink.refuse.add(t);
      await service.submit("user_a", about(EXT, t));
    }
    expect(await relay.forwardPending()).toEqual([]);
    expect(sink.tried).toHaveLength(3);
    const left = ["R1", "R2", "R3", "R4"].filter((t) => !sink.tried.includes(t));

    sink.tried.length = 0;
    sink.refuse.clear();
    expect(await relay.forwardPending()).toHaveLength(1);
    expect(sink.tried).toEqual(left);
    advance(24 * 3_600_000);
    expect(await relay.forwardPending()).toHaveLength(3);
  });

  it("remembers a refusal from attach() too", async () => {
    const { service } = makeService();
    const sink = new ScriptedSink();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink } });
    relay.attach();
    sink.refuse.add("Refused");
    await service.submit("user_a", about(EXT, "Refused"));
    await new Promise((r) => setTimeout(r, 0));
    expect(sink.tried).toEqual(["Refused"]);
    await relay.forwardPending();
    expect(sink.tried).toEqual(["Refused"]);
  });

  it("holds the daily cap when forwards of different requests run at once", async () => {
    const { service } = makeService();
    const sink = new ScriptedSink();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, maxPerDay: 1 });
    const ids = [];
    for (const t of ["A", "B", "C"]) ids.push((await service.submit("user_a", about(EXT, t))).requestId);
    const results = await Promise.allSettled(ids.map((id) => relay.forward(id)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(sink.forwarded).toHaveLength(1);
  });

  it("stops the whole run at the daily cap", async () => {
    const { service } = makeService();
    const a = new ScriptedSink();
    const b = new ScriptedSink();
    const errors: unknown[] = [];
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: a, [OTHER]: b }, maxPerDay: 1, onError: (e) => void errors.push(e) });
    await service.submit("user_a", about(EXT, "A1"));
    await service.submit("user_a", about(OTHER, "B1"));
    await service.submit("user_a", about(EXT, "A2"));
    expect(await relay.forwardPending()).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(RelayCapError);
  });
});

describe("relay workers that share a store", () => {
  /** A sink that answers only when let go, and can lose its answer after filing. */
  class SlowSink implements UpstreamSink {
    filed: string[] = [];
    loseAnswer = false;
    canFind = true;
    private waiting: (() => void)[] = [];
    finds = 0;
    async forward(req: UpstreamRequest) {
      await new Promise<void>((go) => this.waiting.push(go));
      this.filed.push(req.key!);
      if (this.loseAnswer) throw new Error("answer lost");
      return { ref: `ref-${this.filed.length}` };
    }
    find?: UpstreamSink["find"] = async (req) => {
      this.finds += 1;
      const at = this.filed.indexOf(req.key!);
      return at < 0 ? null : { ref: `ref-${at + 1}` };
    };
    async poll(): Promise<UpstreamState> {
      return { state: "open" };
    }
    release() {
      for (const go of this.waiting.splice(0)) go();
    }
    get asked() {
      return this.waiting.length;
    }
  }
  const settle = () => new Promise((r) => setTimeout(r, 5));

  it("forwards a request once when two workers take it at the same time", async () => {
    const { service } = makeService();
    const sink = new SlowSink();
    const one = new UpstreamRelay({ service, sinks: { [EXT]: sink } });
    const two = new UpstreamRelay({ service, sinks: { [EXT]: sink } });
    const filed = await service.submit("user_a", about(EXT, "Shared"));
    const both = Promise.all([one.forward(filed.requestId), two.forward(filed.requestId)]);
    await settle();
    expect(sink.asked).toBe(1);
    sink.release();
    const links = await both;
    expect(sink.filed).toHaveLength(1);
    expect(links.filter(Boolean)).toHaveLength(1);
    const record = await service.recordOf(filed.requestId);
    expect(record.upstream?.ref).toBe("ref-1");
    expect(record.relayClaim).toBeUndefined();
    // The worker that stood back finds the link on its next run and sends nothing.
    expect(await two.forwardPending()).toEqual([]);
    expect(sink.filed).toHaveLength(1);
  });

  it("holds a request for the worker whose forward has not answered, then lets another take it over", async () => {
    const { service, advance } = makeService();
    const sink = new SlowSink();
    sink.loseAnswer = true;
    const one = new UpstreamRelay({ service, sinks: { [EXT]: sink }, claimMinutes: 10 });
    const two = new UpstreamRelay({ service, sinks: { [EXT]: sink }, claimMinutes: 10 });
    const filed = await service.submit("user_a", about(EXT, "Lost answer"));
    const first = one.forward(filed.requestId).catch((e: Error) => e.message);
    await settle();
    sink.release();
    expect(await first).toBe("answer lost");
    // The place has it, the link was never stored, and the claim still stands.
    expect(sink.filed).toHaveLength(1);
    expect(await two.forward(filed.requestId)).toBeNull();
    advance(11 * 60_000);
    // The next worker asks the sink before filing, and records the copy already there.
    const link = await two.forward(filed.requestId);
    expect(link?.ref).toBe("ref-1");
    expect(sink.finds).toBe(1);
    expect(sink.filed).toHaveLength(1);
  });

  it("takes its claim afresh after a slow lookup, so a worker arriving during the send stands back", async () => {
    const { service, advance } = makeService();
    let fail = true;
    let go: (() => void) | undefined;
    let forwards = 0;
    const sink: UpstreamSink = {
      async forward() {
        forwards += 1;
        if (fail) throw new Error("no answer");
        await new Promise<void>((r) => (go = r));
        return { ref: `ref-${forwards}` };
      },
      // The lookup uses up all but a second of a one-minute claim.
      find: async () => (advance(59_000), null),
      poll: async () => ({ state: "open" }),
    };
    const one = new UpstreamRelay({ service, sinks: { [EXT]: sink }, claimMinutes: 1 });
    const two = new UpstreamRelay({ service, sinks: { [EXT]: sink }, claimMinutes: 1 });
    const filed = await service.submit("user_a", about(EXT, "Slow lookup"));
    await expect(one.forward(filed.requestId)).rejects.toThrow("no answer");
    fail = false;
    advance(2 * 60_000);
    const sending = one.forward(filed.requestId);
    await settle();
    expect(forwards).toBe(2);
    // 60.5 seconds after the retry began, 1.5 seconds into its send.
    advance(1_500);
    expect(await two.forward(filed.requestId)).toBeNull();
    expect(forwards).toBe(2);
    go!();
    expect((await sending)?.ref).toBe("ref-2");
  });

  it("files again after a lost answer when the sink's place does not have the request", async () => {
    const { service, advance } = makeService();
    const sink = new ScriptedSink();
    sink.down = true;
    let finds = 0;
    const withFind: UpstreamSink = { forward: (r) => sink.forward(r), poll: () => sink.poll(), find: async () => (finds++, null) };
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: withFind } });
    const filed = await service.submit("user_a", about(EXT, "Down"));
    await expect(relay.forward(filed.requestId)).rejects.toThrow("sink down");
    sink.down = false;
    advance(1);
    expect((await relay.forward(filed.requestId))?.ref).toBe("ref-1");
    expect(finds).toBe(1);
  });

  it("gives up its claim when the place refuses the request or the cap is reached", async () => {
    const { service } = makeService();
    const sink = new ScriptedSink();
    sink.refuse.add("Refused");
    const one = new UpstreamRelay({ service, sinks: { [EXT]: sink }, maxPerDay: 1 });
    const refused = await service.submit("user_a", about(EXT, "Refused"));
    await expect(one.forward(refused.requestId)).rejects.toBeInstanceOf(UpstreamRejectedError);
    expect((await service.recordOf(refused.requestId)).relayClaim).toBeUndefined();
    const a = await service.submit("user_a", about(EXT, "A"));
    const b = await service.submit("user_a", about(EXT, "B"));
    await one.forward(a.requestId);
    await expect(one.forward(b.requestId)).rejects.toBeInstanceOf(RelayCapError);
    expect((await service.recordOf(b.requestId)).relayClaim).toBeUndefined();
    // Another worker can take it at once.
    const two = new UpstreamRelay({ service, sinks: { [EXT]: sink } });
    expect((await two.forward(b.requestId))?.ref).toBe("ref-2");
  });

  it("keeps the first link when a forward that outlived its claim answers late", async () => {
    const { service, advance } = makeService();
    const sink = new SlowSink();
    delete sink.find;
    const errors: string[] = [];
    const one = new UpstreamRelay({ service, sinks: { [EXT]: sink }, onError: (e) => void errors.push((e as Error).message) });
    const two = new UpstreamRelay({ service, sinks: { [EXT]: sink }, onError: (e) => void errors.push((e as Error).message) });
    const filed = await service.submit("user_a", about(EXT, "Slow"));
    const slow = one.forward(filed.requestId);
    await settle();
    advance(11 * 60_000);
    const fast = two.forward(filed.requestId);
    await settle();
    // Both are in the sink now: the place files the request twice.
    expect(sink.asked).toBe(2);
    sink.release();
    const links = await Promise.all([fast, slow]);
    const kept = (await service.recordOf(filed.requestId)).upstream!.ref;
    expect(links.map((l) => l?.ref)).toEqual([kept, kept]);
    expect(errors.filter((m) => /filed twice/.test(m))).toHaveLength(1);
  });

  it("goes on with the next request when the sink cannot tell whether one was filed", async () => {
    const { service, advance } = makeService();
    const sink = new ScriptedSink();
    sink.down = true;
    const unsure: UpstreamSink = { forward: (r) => sink.forward(r), poll: () => sink.poll(), find: async () => { throw new Error("cannot tell"); } };
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: unsure } });
    const a = await service.submit("user_a", about(EXT, "A"));
    await expect(relay.forward(a.requestId)).rejects.toThrow("sink down");
    sink.down = false;
    const b = await service.submit("user_a", about(EXT, "B"));
    advance(1);
    expect(await relay.forwardPending()).toEqual([b.requestId]);
    expect((await service.recordOf(a.requestId)).upstream).toBeUndefined();
  });

  it("does not send a request withdrawn while the sink was looking for an earlier copy", async () => {
    const { service, advance } = makeService();
    const sink = new ScriptedSink();
    sink.down = true;
    let withdraw: (() => Promise<unknown>) | undefined;
    const slow: UpstreamSink = { forward: (r) => sink.forward(r), poll: () => sink.poll(), find: async () => (await withdraw?.(), null) };
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: slow } });
    const filed = await service.submit("user_a", about(EXT, "Withdrawn"));
    await expect(relay.forward(filed.requestId)).rejects.toThrow("sink down");
    sink.down = false;
    sink.tried.length = 0;
    advance(1);
    withdraw = () => service.withdraw("user_a", filed.requestId);
    expect(await relay.forward(filed.requestId)).toBeNull();
    expect(sink.tried).toEqual([]);
  });

  it("never returns the claim to a caller", async () => {
    const { service } = makeService();
    const filed = await service.submit("user_a", about(EXT, "Private"));
    await service.claimRelay(filed.requestId, "worker-1", 60_000);
    const status = await service.get("user_a", filed.requestId);
    expect(JSON.stringify(status)).not.toMatch(/relayClaim|relayKey|worker-1/);
    expect(JSON.stringify(await service.list("user_a"))).not.toMatch(/relayClaim|worker-1/);
  });
});

describe("ChangeRequestsEndpointSink", () => {
  it("turns the endpoint refusing one request into UpstreamRejectedError, and anything else into a plain failure", async () => {
    const refusing = new ChangeRequestsEndpointSink({
      call: async () => {
        throw Object.assign(new Error("title too long"), { code: -32602, data: { reason: "invalid_params" } });
      },
    });
    const limited = new ChangeRequestsEndpointSink({
      call: async () => {
        throw Object.assign(new Error("slow down"), { code: -32602, data: { reason: "rate_limited" } });
      },
    });
    const req: UpstreamRequest = { requestId: "crq_1", kind: "bug", title: "t", description: "d", submittedAt: "2026-01-01T00:00:00Z" };
    await expect(refusing.forward(req)).rejects.toBeInstanceOf(UpstreamRejectedError);
    const error = await limited.forward(req).catch((e) => e);
    expect(error).not.toBeInstanceOf(UpstreamRejectedError);
  });

  it("reads when the change went live there, and the relay dates the stage with it when it can be believed", async () => {
    const { service, advance, nowIso } = makeService();
    let live = "";
    const sink = new ChangeRequestsEndpointSink({
      call: async (method) => {
        if (method === "changeRequests/submit") return { requestId: "crq_up", ticket: "crt_x" };
        return { status: "shipped", resolution: { availability: "all" }, stages: { requested: "2026-01-01T00:00:00Z", live } };
      },
    });
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, now: () => new Date(nowIso()) });

    const a = await service.submit("user_a", about(EXT, "A"));
    await relay.forward(a.requestId);
    advance(3_600_000);
    live = nowIso();
    advance(24 * 3_600_000);
    await relay.sync();
    expect((await service.recordOf(a.requestId)).stages.live).toBe(live);

    // A time from before the forward is moved up to it, so live never comes before triage.
    const early = await service.submit("user_a", about(EXT, "Early"));
    await relay.forward(early.requestId);
    const forwardedAt = (await service.recordOf(early.requestId)).upstream!.forwardedAt;
    live = "2020-01-01T00:00:00Z";
    advance(3_600_000);
    await relay.sync();
    expect((await service.recordOf(early.requestId)).stages.live).toBe(forwardedAt);

    // A time from the future, or not a time, is dropped.
    for (const bad of ["2999-01-01T00:00:00Z", "not a time", "2026-02-30T00:00:00Z"]) {
      const r = await service.submit("user_a", about(EXT, `B ${bad}`));
      await relay.forward(r.requestId);
      live = bad;
      await relay.sync();
      expect((await service.recordOf(r.requestId)).stages.live).toBe(nowIso());
    }
  });

  const refused = () => Object.assign(new Error("The feed this cursor was paging through has changed. Start again without a cursor."), { code: -32602, data: { reason: "invalid_params" } });

  it("fails the read, so the check stays due, when a restart reaches an instance behind the first", async () => {
    const pages: (string | undefined)[] = [];
    const sink = new ChangeRequestsEndpointSink({
      call: async (method, params) => {
        if (method !== "changeRequests/changes") return {};
        const cursor = (params as { cursor?: string }).cursor;
        pages.push(cursor);
        if (cursor) throw refused();
        // After the restart the read lands on an instance still on the older revision.
        if (pages.length > 2) return { changes: [{ version: "2026.12.03", type: "added", summary: "B." }] };
        return { changes: [{ version: "2026.12.04", type: "added", breaking: true, summary: "A1." }], nextCursor: "c1" };
      },
    });
    await expect(sink.revisionsSince("2026.12.01")).rejects.toThrow(/moved between revisions/);
    expect(pages).toEqual([undefined, "c1", undefined]);
  });

  it("answers from the restarted read alone when it reaches the same or a newer revision", async () => {
    let n = 0;
    const sink = new ChangeRequestsEndpointSink({
      call: async (method, params) => {
        if (method !== "changeRequests/changes") return {};
        const cursor = (params as { cursor?: string }).cursor;
        n += 1;
        if (n === 1) return { changes: [{ version: "2026.12.03", type: "added", summary: "Same." }], nextCursor: "c1" };
        if (cursor) throw refused();
        return { changes: [{ version: "2026.12.04", type: "added", summary: "Newer." }, { version: "2026.12.03", type: "added", summary: "Same." }, { version: "2026.12.03", type: "changed", breaking: true, summary: "Same." }] };
      },
    });
    const got = await sink.revisionsSince("2026.12.01");
    expect(got.map((r) => `${r.version} ${r.type}`)).toEqual(["2026.12.04 added", "2026.12.03 added", "2026.12.03 changed"]);
  });

  it("does not start again on any other error", async () => {
    let n = 0;
    const sink = new ChangeRequestsEndpointSink({
      call: async (method) => {
        if (method !== "changeRequests/changes") return {};
        n += 1;
        if (n === 2) throw new Error("timed out");
        return { changes: [], nextCursor: "c" };
      },
    });
    await expect(sink.revisionsSince("2026.12.01")).rejects.toThrow(/timed out/);
    expect(n).toBe(2);
  });

  it("gives the restart a fresh page budget, so a refusal on the last page still reads the feed", async () => {
    let n = 0;
    let restartedAt = 0;
    const sink = new ChangeRequestsEndpointSink({
      call: async (method, params) => {
        if (method !== "changeRequests/changes") return {};
        const cursor = (params as { cursor?: string }).cursor;
        n += 1;
        if (cursor && n === 20) {
          restartedAt = n;
          throw refused();
        }
        if (restartedAt && !cursor) return { changes: [{ version: "2026.12.03", type: "added", summary: "Fresh." }] };
        return { changes: [{ version: "2026.12.02", type: "added", summary: `P${n}.` }], nextCursor: `c${n}` };
      },
    });
    const got = await sink.revisionsSince("2026.12.01");
    expect(got.map((r) => r.summary)).toEqual(["Fresh."]);
  });

  it("does not take a revision from its own feed read, and dates the ones it keeps", async () => {
    let clock = Date.parse("2027-01-01T00:00:00Z");
    const methods: string[] = [];
    const meta = { _meta: { [EXT]: { specVersion: SPEC_VERSION } } };
    const sink = new ChangeRequestsEndpointSink({
      now: () => new Date(clock),
      call: async (method) => {
        methods.push(method);
        if (method === "changeRequests/submit") return { requestId: "crq_up", ticket: "crt_x", ...meta };
        if (method === "changeRequests/changes") return { changes: [], ...meta };
        return { status: "received", ...meta };
      },
    });
    await sink.revisionsSince(SPEC_VERSION);
    expect(sink.takeRevision()).toBeUndefined();

    await sink.poll("crq_up crt_x");
    const readAt = new Date(clock).toISOString();
    clock += 2 * 3_600_000;
    expect(sink.takeRevisionSeen()).toEqual({ revision: SPEC_VERSION, at: readAt });
    expect(sink.takeRevision()).toBeUndefined();
  });

  it("counts an answer that says the maintainers have not moved only from when it was read", async () => {
    const { service } = makeService();
    let clock = Date.parse("2027-01-01T00:00:00Z");
    const week = 7 * 24 * 3_600_000;
    const asked: string[] = [];
    let seen: { revision: string; at: string } | undefined;
    const sink: UpstreamSink = {
      forward: async () => ({ ref: "r" }),
      poll: async () => ({ state: "open" }),
      takeRevisionSeen: () => {
        const s = seen;
        seen = undefined;
        return s;
      },
      revisionsSince: async (since) => {
        asked.push(since);
        return [];
      },
    };
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, extensionId: EXT, now: () => new Date(clock) });
    await relay.checkRevisions();
    expect(asked).toHaveLength(1);
    // Read a day after the check, and taken only once the week is up: it counts from that day.
    seen = { revision: SPEC_VERSION, at: new Date(clock + 24 * 3_600_000).toISOString() };
    clock += week;
    await relay.checkRevisions();
    expect(asked).toHaveLength(1);
    clock += 24 * 3_600_000;
    await relay.checkRevisions();
    expect(asked).toHaveLength(2);
    // One read a full week before it is taken says nothing about now.
    seen = { revision: SPEC_VERSION, at: new Date(clock).toISOString() };
    clock += week;
    await relay.checkRevisions();
    expect(asked).toHaveLength(3);
  });

  it("keeps the newest revision named since the last take", async () => {
    const answers = ["2099.01.01", "2026.01.01"];
    const sink = new ChangeRequestsEndpointSink({
      call: async () => ({ status: "received", _meta: { [EXT]: { specVersion: answers.shift() } } }),
    });
    await sink.poll("crq_up crt_x");
    await sink.poll("crq_up crt_x");
    expect(sink.takeRevision()).toBe("2099.01.01");
  });

  it("reads the feed on force even when an answer said the maintainers have not moved", async () => {
    const { service } = makeService();
    const asked: string[] = [];
    const sink: UpstreamSink = {
      forward: async () => ({ ref: "r" }),
      poll: async () => ({ state: "open" }),
      takeRevision: () => SPEC_VERSION,
      revisionsSince: async (since) => {
        asked.push(since);
        return [];
      },
    };
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, extensionId: EXT });
    await relay.checkRevisions();
    expect(asked).toEqual([]);
    await relay.checkRevisions({ force: true });
    expect(asked).toEqual([SPEC_VERSION]);
  });
});

describe("GitHubIssueSink", () => {
  const issue = (n: number, state: "open" | "closed", reason?: string, extra: Record<string, unknown> = {}) => ({
    number: n,
    html_url: `https://github.example/o/r/issues/${n}`,
    state,
    state_reason: reason ?? null,
    closed_at: state === "closed" ? "2026-02-01T00:00:00Z" : null,
    closed_by: state === "closed" ? { login: "maint" } : null,
    ...extra,
  });
  const by = (login: string, body: string) => ({ body, user: { login } });

  function fake(routes: Record<string, unknown>) {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      const path = new URL(url).pathname;
      if (!(path in routes)) return new Response("{}", { status: 404 });
      return new Response(JSON.stringify(routes[path]), { status: 200 });
    }) as unknown as typeof fetch;
    return { urls, sink: new GitHubIssueSink({ repo: "o/r", token: "t", apiBase: "https://api.github.example", fetch: fetchImpl }) };
  }

  it("finds the issue an earlier forward opened by its hidden marker, the oldest one first", async () => {
    const req: UpstreamRequest = { requestId: "crq_1", kind: "friction", title: "T", description: "d", submittedAt: "2026-01-05T12:00:00.000Z", key: "relay:abc" };
    const marker = /<!-- relayed-copy: [0-9a-f]{32} -->/.exec(issueBody(req))![0];
    expect(marker).not.toContain("abc");
    const relay = { user: { login: "relay-bot" } };
    const { urls, sink } = fake({
      "/user": { login: "relay-bot" },
      "/repos/o/r/issues": [
        issue(2, "closed", "completed", { body: `an older issue someone edited\n${marker}`, user: { login: "someone" } }),
        issue(3, "open", undefined, { body: "something else", ...relay }),
        issue(4, "open", undefined, { body: `text\n${marker}`, pull_request: {}, ...relay }),
        issue(5, "open", undefined, { body: `text\n${marker}`, ...relay }),
        issue(9, "closed", "completed", { body: `copied\n${marker}`, ...relay }),
      ],
    });
    expect(await sink.find(req)).toEqual({ ref: "o/r#5", url: "https://github.example/o/r/issues/5" });
    const list = urls.find((u) => u.includes("/issues?"))!;
    expect(list).toContain("creator=relay-bot");
    expect(list).toContain("sort=created&direction=asc");
    expect(list).toContain("since=2026-01-04T12%3A00%3A00.000Z");
    expect(list).not.toContain("labels=");
    // The account is read once.
    await sink.find(req);
    expect(urls.filter((u) => u.endsWith("/user"))).toHaveLength(1);
    expect(await sink.find({ ...req, key: "relay:other" })).toBeNull();
    expect(await sink.find({ ...req, key: undefined })).toBeNull();
  });

  it("does not guess when there are too many issues to read", async () => {
    const { sink } = fake({ "/user": { login: "relay-bot" }, "/repos/o/r/issues": Array.from({ length: 100 }, (_, n) => issue(n + 1, "open", undefined, { body: "x" })) });
    await expect(sink.find({ requestId: "crq_1", kind: "friction", title: "T", description: "d", submittedAt: "2026-01-05T12:00:00.000Z", key: "relay:abc" })).rejects.toThrow(/Too many issues/);
  });

  it("needs the operator to name the API host", () => {
    expect(() => new GitHubIssueSink({ repo: "o/r", token: "t" } as never)).toThrow(/apiBase/);
    expect(() => new GitHubIssueSink({ repo: "o/r", token: "t", apiBase: "api.github.example" })).toThrow(/apiBase/);
    expect(() => new GitHubIssueSink({ repo: "o/r", token: "t", apiBase: "http://api.github.example" })).toThrow(/apiBase/);
    expect(() => new GitHubIssueSink({ repo: "o/r", token: "t", apiBase: "http://localhost:8080" })).not.toThrow();
  });

  it("follows a duplicate to the issue a maintainer named, and gives the request that issue's outcome", async () => {
    const { sink, urls } = fake({
      "/repos/o/r/issues/7": issue(7, "closed", "duplicate"),
      "/repos/o/r/issues/7/comments": [
        { body: "Duplicate of #3", user: { login: "Maint" } },
        // Later, from someone who did not close it: ignored.
        { body: "Duplicate of #99", user: { login: "passer-by" } },
      ],
      "/repos/o/r/issues/3": issue(3, "closed", "completed"),
    });
    expect(await sink.poll("o/r#7")).toEqual({ state: "shipped", url: "https://github.example/o/r/issues/3", at: "2026-02-01T00:00:00Z" });
    expect(urls.every((u) => u.startsWith("https://api.github.example/"))).toBe(true);
    expect(urls.some((u) => u.includes("/issues/99"))).toBe(false);
  });

  it("keeps a duplicate open while the surviving issue is open, and declines one with no issue named or a loop", async () => {
    const open = fake({
      "/repos/o/r/issues/7": issue(7, "closed", "duplicate"),
      "/repos/o/r/issues/7/comments": [by("maint", "Duplicate of #3")],
      "/repos/o/r/issues/3": issue(3, "open"),
    });
    expect(await open.sink.poll("o/r#7")).toEqual({ state: "open" });

    const unnamed = fake({
      "/repos/o/r/issues/7": issue(7, "closed", "duplicate"),
      "/repos/o/r/issues/7/comments": [by("org-member", "Duplicate of #3")],
    });
    expect(await unnamed.sink.poll("o/r#7")).toMatchObject({ state: "declined" });

    const loop = fake({
      "/repos/o/r/issues/7": issue(7, "closed", "duplicate"),
      "/repos/o/r/issues/7/comments": [by("maint", "Duplicate of #3")],
      "/repos/o/r/issues/3": issue(3, "closed", "duplicate"),
      "/repos/o/r/issues/3/comments": [by("maint", "Duplicate of #7")],
    });
    // A loop never ends in an answer: declined, as when no issue is named.
    expect(await loop.sink.poll("o/r#7")).toMatchObject({ state: "declined" });
  });

  it("declines a duplicate of a pull request closed without merging, and ships one that merged", async () => {
    const unmerged = fake({
      "/repos/o/r/issues/7": issue(7, "closed", "duplicate"),
      "/repos/o/r/issues/7/comments": [by("maint", "Duplicate of #3")],
      "/repos/o/r/issues/3": issue(3, "closed", null as never, { pull_request: { merged_at: null } }),
    });
    expect(await unmerged.sink.poll("o/r#7")).toMatchObject({ state: "declined" });
    const merged = fake({
      "/repos/o/r/issues/7": issue(7, "closed", "duplicate"),
      "/repos/o/r/issues/7/comments": [by("maint", "Duplicate of #3")],
      "/repos/o/r/issues/3": issue(3, "closed", null as never, { pull_request: { merged_at: "2026-01-20T00:00:00Z" } }),
    });
    expect(await merged.sink.poll("o/r#7")).toMatchObject({ state: "shipped", at: "2026-01-20T00:00:00Z" });
  });

  it("waits when there are too many comments to tell which link is current", async () => {
    const many = Array.from({ length: 100 }, () => by("someone", "+1"));
    const routes: Record<string, unknown> = { "/repos/o/r/issues/7": issue(7, "closed", "duplicate") };
    const { sink } = fake(routes);
    // Every page full: the route ignores the page number.
    routes["/repos/o/r/issues/7/comments"] = many;
    expect(await sink.poll("o/r#7")).toEqual({ state: "open" });
  });

  it("does not believe an issue its own author closed, unless they closed the relay's issue too", async () => {
    const selfClosed = (login: string) => fake({
      "/repos/o/r/issues/7": issue(7, "closed", "duplicate"),
      "/repos/o/r/issues/7/comments": [by("maint", "Duplicate of #3")],
      "/repos/o/r/issues/3": issue(3, "closed", "completed", { user: { login }, closed_by: { login } }),
    });
    expect(await selfClosed("outsider").sink.poll("o/r#7")).toMatchObject({ state: "declined", url: "https://github.example/o/r/issues/7" });
    expect(await selfClosed("maint").sink.poll("o/r#7")).toMatchObject({ state: "shipped" });
    // Closed by someone other than its author: that takes triage rights.
    const other = fake({
      "/repos/o/r/issues/7": issue(7, "closed", "duplicate"),
      "/repos/o/r/issues/7/comments": [by("maint", "Duplicate of #3")],
      "/repos/o/r/issues/3": issue(3, "closed", "completed", { user: { login: "outsider" }, closed_by: { login: "triager" } }),
    });
    expect(await other.sink.poll("o/r#7")).toMatchObject({ state: "shipped" });
  });

  it("declines a duplicate that names an issue that does not exist", async () => {
    const { sink } = fake({
      "/repos/o/r/issues/7": issue(7, "closed", "duplicate"),
      "/repos/o/r/issues/7/comments": [by("maint", "Duplicate of #404")],
    });
    expect(await sink.poll("o/r#7")).toMatchObject({ state: "declined" });
  });

  it("ships a duplicate of a pull request its own author merged", async () => {
    const { sink } = fake({
      "/repos/o/r/issues/7": issue(7, "closed", "duplicate"),
      "/repos/o/r/issues/7/comments": [by("maint", "Duplicate of #3")],
      "/repos/o/r/issues/3": issue(3, "closed", null as never, { user: { login: "dev" }, closed_by: { login: "dev" }, pull_request: { merged_at: "2026-01-20T00:00:00Z" } }),
    });
    expect(await sink.poll("o/r#7")).toMatchObject({ state: "shipped", at: "2026-01-20T00:00:00Z" });
  });

  it("ignores a link to the same repository name on another host", async () => {
    const { sink, urls } = fake({
      "/repos/o/r/issues/7": issue(7, "closed", "duplicate"),
      "/repos/o/r/issues/7/comments": [by("maint", "Duplicate of https://elsewhere.example/o/r/issues/3")],
      "/repos/o/r/issues/3": issue(3, "closed", "completed"),
    });
    expect(await sink.poll("o/r#7")).toMatchObject({ state: "declined", url: "https://github.example/o/r/issues/7" });
    expect(urls.some((u) => u.endsWith("/issues/3"))).toBe(false);
  });

  it("follows the closer's latest reference, even when it names one it cannot follow", async () => {
    const { sink, urls } = fake({
      "/repos/o/r/issues/7": issue(7, "closed", "duplicate"),
      "/repos/o/r/issues/7/comments": [by("maint", "Duplicate of #3"), by("maint", "Duplicate of other/repo#8")],
      "/repos/o/r/issues/3": issue(3, "closed", "completed"),
    });
    expect(await sink.poll("o/r#7")).toMatchObject({ state: "declined" });
    expect(urls.some((u) => u.endsWith("/issues/3"))).toBe(false);
  });

  it("does not follow an issue that was moved to another repository", async () => {
    const { sink } = fake({
      "/repos/o/r/issues/7": issue(7, "closed", "duplicate"),
      "/repos/o/r/issues/7/comments": [by("maint", "Duplicate of #3")],
      "/repos/o/r/issues/3": issue(3, "closed", "completed", { repository_url: "https://api.github.example/repos/x/y" }),
    });
    expect(await sink.poll("o/r#7")).toMatchObject({ state: "declined", url: "https://github.example/o/r/issues/7" });
  });

  it("asks for the pull request when the issue does not say whether it merged", async () => {
    const { sink } = fake({
      "/repos/o/r/issues/7": issue(7, "closed", "duplicate"),
      "/repos/o/r/issues/7/comments": [by("maint", "Duplicate of #3")],
      "/repos/o/r/issues/3": issue(3, "closed", null as never, { pull_request: {} }),
      "/repos/o/r/pulls/3": { merged_at: "2026-01-20T00:00:00Z" },
    });
    expect(await sink.poll("o/r#7")).toMatchObject({ state: "shipped", at: "2026-01-20T00:00:00Z" });
  });

  it("declines a chain longer than it follows", async () => {
    const routes: Record<string, unknown> = {};
    for (const n of [1, 2, 3, 4, 5]) {
      routes[`/repos/o/r/issues/${n}`] = issue(n, "closed", "duplicate");
      routes[`/repos/o/r/issues/${n}/comments`] = [by("maint", `Duplicate of #${n + 1}`)];
    }
    routes["/repos/o/r/issues/6"] = issue(6, "closed", "completed");
    const { sink } = fake(routes);
    expect(await sink.poll("o/r#1")).toMatchObject({ state: "declined" });
  });

  it("declines a duplicate of an issue that is not planned", async () => {
    const { sink } = fake({
      "/repos/o/r/issues/7": issue(7, "closed", "duplicate"),
      "/repos/o/r/issues/7/comments": [by("maint", "Duplicate of https://github.example/o/r/issues/3")],
      "/repos/o/r/issues/3": issue(3, "closed", "not_planned"),
    });
    const state = await sink.poll("o/r#7");
    expect(state).toMatchObject({ state: "declined", url: "https://github.example/o/r/issues/3" });
  });
});

describe("times and revisions from the maintainers", () => {
  it("drops a ship time with no time zone, and never dates live after now", async () => {
    const { service, advance, nowIso } = makeService();
    let live = "";
    const sink = new ChangeRequestsEndpointSink({
      call: async (method) => {
        if (method === "changeRequests/submit") return { requestId: "crq_up", ticket: "crt_x" };
        return { status: "shipped", resolution: { availability: "all" }, stages: { live } };
      },
    });
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, now: () => new Date(nowIso()) });
    const a = await service.submit("user_a", about(EXT, "A"));
    await relay.forward(a.requestId);
    advance(3_600_000);
    live = nowIso().replace("Z", "");
    advance(3_600_000);
    await relay.sync();
    expect((await service.recordOf(a.requestId)).stages.live).toBe(nowIso());
  });

  it("reads only the change requests extension's revision from an answer", async () => {
    const sink = new ChangeRequestsEndpointSink({
      call: async () => ({ status: "received", _meta: { "com.example/other": { specVersion: "2099.01.01" }, [EXT]: { specVersion: "2026.01.01" } } }),
    });
    await sink.poll("crq_up crt_x");
    expect(sink.takeRevision()).toBe("2026.01.01");
  });

  it("reads the feed when an answer's time cannot be believed", async () => {
    const { service } = makeService();
    const asked: string[] = [];
    const sink: UpstreamSink = {
      forward: async () => ({ ref: "r" }),
      poll: async () => ({ state: "open" }),
      takeRevisionSeen: () => ({ revision: SPEC_VERSION, at: "not a time" }),
      revisionsSince: async (since) => {
        asked.push(since);
        return [];
      },
    };
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, extensionId: EXT });
    await relay.checkRevisions();
    expect(asked).toEqual([SPEC_VERSION]);
  });
});

describe("refusals kept on the record", () => {
  const HOUR = 60 * 60 * 1000;

  /** Three requests the sink refuses and a newer one it takes, and a run in a fresh relay. */
  async function scheduled() {
    const made = makeService();
    const sink = new ScriptedSink();
    const ids = { R1: "", R2: "", R3: "", Good: "" };
    for (const title of ["R1", "R2", "R3", "Good"] as const) {
      ids[title] = (await made.service.submit("user_a", about(EXT, title))).requestId;
      made.advance(1000);
    }
    for (const title of ["R1", "R2", "R3"]) sink.refuse.add(title);
    const run = async (sinks: Record<string, UpstreamSink> = { [EXT]: sink }) => {
      sink.tried.length = 0;
      await new UpstreamRelay({ service: made.service, sinks, now: () => new Date(made.nowIso()) }).forwardPending();
      return [...sink.tried];
    };
    return { ...made, sink, ids, run };
  }

  it("reaches a newer request when every run is a new process", async () => {
    const { run, advance } = await scheduled();
    expect(await run()).toEqual(["R1", "R2", "R3"]);
    advance(HOUR);
    expect(await run()).toEqual(["Good"]);
    advance(HOUR);
    expect(await run()).toEqual([]);
  });

  it("tries the refused ones again after a day, one first and the others after newer requests", async () => {
    const { run, advance } = await scheduled();
    await run();
    // One run a day: every refusal is due again on every run.
    advance(24 * HOUR);
    expect(await run()).toEqual(["R1", "Good", "R2", "R3"]);
    advance(23 * HOUR);
    expect(await run()).toEqual([]);
  });

  it("keeps a refusal seen while forwarding a new submission", async () => {
    const { service, nowIso } = makeService();
    const sink = new ScriptedSink();
    sink.refuse.add("New");
    const stop = new UpstreamRelay({ service, sinks: { [EXT]: sink }, now: () => new Date(nowIso()) }).attach();
    const sent = await service.submit("user_a", about(EXT, "New"));
    await expect.poll(async () => (await service.recordOf(sent.requestId)).relayRefused).toEqual({ extension: EXT, at: nowIso() });
    stop();
    await new UpstreamRelay({ service, sinks: { [EXT]: sink }, now: () => new Date(nowIso()) }).forwardPending();
    expect(sink.tried).toEqual(["New"]);
  });

  it("still forwards a refused request on demand, and clears the refusal", async () => {
    const { service, sink, ids, run } = await scheduled();
    await run();
    sink.refuse.clear();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink } });
    expect(await relay.forward(ids.R1)).not.toBeNull();
    const record = await service.recordOf(ids.R1);
    expect(record.relayRefused).toBeUndefined();
    expect(record.relayClaim).toBeUndefined();
  });

  it("does not hold a request back for a refusal under another identifier, or an unusable time", async () => {
    const { store, ids, run, nowIso } = await scheduled();
    await run();
    const set = async (id: string, relayRefused: { extension: string; at: string }) => {
      const record = (await store.get(id))!;
      const expected = record.revision;
      expect(await store.update({ ...record, relayRefused, revision: expected + 1 }, expected)).toBe(true);
    };
    await set(ids.R1, { extension: OTHER, at: nowIso() });
    await set(ids.R2, { extension: EXT, at: "not a time" });
    await set(ids.R3, { extension: EXT, at: new Date(Date.parse(nowIso()) + 48 * HOUR).toISOString() });
    expect(await run()).toEqual(["R1", "R2", "R3"]);
  });

  it("skips the refused request in this process even when the store cannot record it", async () => {
    const { service, sink, nowIso } = await scheduled();
    service.releaseRelay = async () => {
      throw new Error("store down");
    };
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, now: () => new Date(nowIso()) });
    await relay.forwardPending();
    sink.tried.length = 0;
    await relay.forwardPending();
    expect(sink.tried).toEqual(["Good"]);
  });

  it("does not send a request another worker had refused since this run read it", async () => {
    const { service, sink, ids, nowIso } = await scheduled();
    const now = () => new Date(nowIso());
    const other = new UpstreamRelay({ service, sinks: { [EXT]: sink }, now });
    const listAll = service.listAll.bind(service);
    let raced = false;
    service.listAll = async (query) => {
      const page = await listAll(query);
      if (!raced) {
        raced = true;
        for (const id of [ids.R1, ids.R2, ids.R3]) await other.forward(id).catch(() => {});
        sink.tried.length = 0;
      }
      return page;
    };
    expect(await new UpstreamRelay({ service, sinks: { [EXT]: sink }, now }).forwardPending()).toEqual([ids.Good]);
    expect(sink.tried).toEqual(["Good"]);
  });

  it("answers an explicit forward itself when a scheduled try under way skips the request", async () => {
    const { service, sink, ids, nowIso } = await scheduled();
    const now = () => new Date(nowIso());
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, now });
    const other = new UpstreamRelay({ service, sinks: { [EXT]: sink }, now });
    const claimRelay = service.claimRelay.bind(service);
    let forced: Promise<unknown> | undefined;
    service.claimRelay = async (id, ...rest) => {
      if (id === ids.R1 && !forced) {
        // The scheduled try of R1 is under way: it is refused elsewhere, and then asked for.
        forced = Promise.resolve();
        await other.forward(ids.R1).catch(() => {});
        sink.refuse.clear();
        forced = relay.forward(ids.R1);
      }
      return claimRelay(id, ...rest);
    };
    await relay.forwardPending();
    expect(await forced).toMatchObject({ extension: EXT });
  });

  it("keeps the place in line of a refusal the store could not record", async () => {
    const { service, sink, advance, nowIso } = await scheduled();
    const releaseRelay = service.releaseRelay;
    service.releaseRelay = async () => {
      throw new Error("store down");
    };
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, now: () => new Date(nowIso()) });
    await relay.forwardPending();
    service.releaseRelay = releaseRelay;
    advance(24 * HOUR);
    sink.tried.length = 0;
    await relay.forwardPending();
    expect(sink.tried).toEqual(["R1", "Good", "R2", "R3"]);
  });

  it("keeps a refusal the sink gives while looking for an earlier copy", async () => {
    const { service, advance, nowIso } = makeService();
    let finds = 0;
    const sink: UpstreamSink = {
      forward: async () => {
        throw new Error("answer lost");
      },
      find: async () => {
        finds += 1;
        throw new UpstreamRejectedError("refused");
      },
      poll: async () => ({ state: "open" }),
    };
    const run = () => new UpstreamRelay({ service, sinks: { [EXT]: sink }, now: () => new Date(nowIso()) }).forwardPending();
    const sent = await service.submit("user_a", about(EXT, "Lost"));
    await run();
    advance(HOUR);
    await run();
    await run();
    expect(finds).toBe(1);
    // The earlier forward's outcome is still unknown, so the next try looks again.
    expect((await service.recordOf(sent.requestId)).relayClaim).toBeDefined();
  });

  it("still looks for a copy when a later forward's answer was lost", async () => {
    const { service, advance, nowIso } = makeService();
    const now = () => new Date(nowIso());
    let answer: "refuse" | "lose" = "refuse";
    let finds = 0;
    let lookupDown = true;
    const sink: UpstreamSink = {
      forward: async () => {
        throw answer === "refuse" ? new UpstreamRejectedError("refused") : new Error("answer lost");
      },
      find: async () => {
        finds += 1;
        if (lookupDown) throw new Error("lookup down");
        return { ref: "found" };
      },
      poll: async () => ({ state: "open" }),
    };
    const relay = () => new UpstreamRelay({ service, sinks: { [EXT]: sink }, now });
    const sent = await service.submit("user_a", about(EXT, "Lost later"));
    await relay().forwardPending();
    advance(HOUR);
    answer = "lose";
    await expect(relay().forward(sent.requestId)).rejects.toThrow("answer lost");
    advance(HOUR);
    // A lookup that fails for now does not bring the old refusal back.
    expect(await relay().forwardPending()).toEqual([]);
    lookupDown = false;
    expect(await relay().forwardPending()).toEqual([sent.requestId]);
    expect(finds).toBe(2);
  });

  it("does not send after a slow lookup when another worker had the request refused meanwhile", async () => {
    const { service, advance, nowIso } = makeService();
    const now = () => new Date(nowIso());
    let sends = 0;
    let slow = true;
    const refusing: UpstreamSink = {
      forward: async () => {
        sends += 1;
        throw sends === 1 ? new Error("answer lost") : new UpstreamRejectedError("refused");
      },
      find: async () => {
        if (slow) {
          slow = false;
          advance(HOUR);
          await relay().forward(sent.requestId).catch(() => {});
        }
        return null;
      },
      poll: async () => ({ state: "open" }),
    };
    const relay = () => new UpstreamRelay({ service, sinks: { [EXT]: refusing }, now });
    const sent = await service.submit("user_a", about(EXT, "Slow"));
    await relay().forwardPending();
    advance(HOUR);
    await relay().forwardPending();
    expect(sends).toBe(2);
  });

  it("gets back to an old refusal although new ones pause the sink on every run", async () => {
    const { service, sink, ids, run, advance } = await scheduled();
    await run();
    sink.refuse.delete("R1");
    for (const n of [1, 2, 3]) {
      sink.refuse.add(`New ${n}`);
      await service.submit("user_a", about(EXT, `New ${n}`));
    }
    advance(24 * HOUR);
    await run();
    expect((await service.recordOf(ids.R1)).upstream).toBeDefined();
  });

  it("never shows a caller the refusal", async () => {
    const { service, ids, run } = await scheduled();
    await run();
    expect((await service.recordOf(ids.R1)).relayRefused).toBeDefined();
    expect(JSON.stringify([await service.get("user_a", ids.R1), await service.list("user_a")])).not.toContain("relayRefused");
  });
});
