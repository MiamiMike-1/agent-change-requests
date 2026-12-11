import { describe, expect, it } from "vitest";
import {
  ChangeRequestsEndpointSink,
  GitHubIssueSink,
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
    for (const bad of ["2999-01-01T00:00:00Z", "not a time"]) {
      const r = await service.submit("user_a", about(EXT, `B ${bad}`));
      await relay.forward(r.requestId);
      live = bad;
      await relay.sync();
      expect((await service.recordOf(r.requestId)).stages.live).toBe(nowIso());
    }
  });

  it("does not take a revision from its own feed read, or one seen too long ago, as a fresh answer", async () => {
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
    clock += 2 * 3_600_000;
    expect(sink.takeRevision()).toBeUndefined();

    await sink.poll("crq_up crt_x");
    expect(sink.takeRevision()).toBe(SPEC_VERSION);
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
  const issue = (n: number, state: "open" | "closed", reason?: string) => ({
    number: n,
    html_url: `https://github.example/o/r/issues/${n}`,
    state,
    state_reason: reason ?? null,
    closed_at: state === "closed" ? "2026-02-01T00:00:00Z" : null,
  });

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
        { body: "Duplicate of #99", author_association: "NONE" },
        { body: "Duplicate of #3", author_association: "MEMBER" },
      ],
      "/repos/o/r/issues/3": issue(3, "closed", "completed"),
    });
    expect(await sink.poll("o/r#7")).toEqual({ state: "shipped", url: "https://github.example/o/r/issues/3", at: "2026-02-01T00:00:00Z" });
    expect(urls.every((u) => u.startsWith("https://api.github.example/"))).toBe(true);
    expect(urls.some((u) => u.includes("/issues/99"))).toBe(false);
  });

  it("keeps a duplicate open while the surviving issue is open, and declines one with no issue named", async () => {
    const open = fake({
      "/repos/o/r/issues/7": issue(7, "closed", "duplicate"),
      "/repos/o/r/issues/7/comments": [{ body: "Duplicate of #3", author_association: "OWNER" }],
      "/repos/o/r/issues/3": issue(3, "open"),
    });
    expect(await open.sink.poll("o/r#7")).toEqual({ state: "open" });

    const unnamed = fake({
      "/repos/o/r/issues/7": issue(7, "closed", "duplicate"),
      "/repos/o/r/issues/7/comments": [{ body: "Duplicate of #3", author_association: "CONTRIBUTOR" }],
    });
    expect(await unnamed.sink.poll("o/r#7")).toMatchObject({ state: "declined" });

    const loop = fake({
      "/repos/o/r/issues/7": issue(7, "closed", "duplicate"),
      "/repos/o/r/issues/7/comments": [{ body: "Duplicate of #3", author_association: "OWNER" }],
      "/repos/o/r/issues/3": issue(3, "closed", "duplicate"),
      "/repos/o/r/issues/3/comments": [{ body: "Duplicate of #7", author_association: "OWNER" }],
    });
    expect(await loop.sink.poll("o/r#7")).toEqual({ state: "open" });
  });

  it("declines a duplicate of an issue that is not planned", async () => {
    const { sink } = fake({
      "/repos/o/r/issues/7": issue(7, "closed", "duplicate"),
      "/repos/o/r/issues/7/comments": [{ body: "Duplicate of https://github.example/o/r/issues/3", author_association: "COLLABORATOR" }],
      "/repos/o/r/issues/3": issue(3, "closed", "not_planned"),
    });
    const state = await sink.poll("o/r#7");
    expect(state).toMatchObject({ state: "declined", url: "https://github.example/o/r/issues/3" });
  });
});
