import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { installChangeRequests } from "../src/middleware.js";
import { ChangeRequestsEndpointSink, GitHubIssueSink, issueBody, relayKey, relayLabel, UpstreamRelay, upstreamRequest, wrapSink, type UpstreamRequest, type UpstreamSink, type UpstreamState } from "../src/upstream.js";
import { SPEC_VERSION } from "../src/types.js";
import { makeService, request } from "./helpers.js";

class FakeSink implements UpstreamSink {
  forwarded: UpstreamRequest[] = [];
  states = new Map<string, UpstreamState>();
  fail = false;
  async forward(req: UpstreamRequest): Promise<{ ref: string; url?: string }> {
    if (this.fail) throw new Error("sink down");
    this.forwarded.push(req);
    const ref = `o/r#${this.forwarded.length}`;
    return { ref, url: `https://github.com/o/r/issues/${this.forwarded.length}` };
  }
  async poll(ref: string): Promise<UpstreamState> {
    return this.states.get(ref) ?? { state: "open" };
  }
}

const EXT = "com.example/change-requests";

const specRequest = (overrides: Record<string, unknown> = {}) =>
  request({
    kind: "friction",
    title: "The update notice line is easy to miss",
    description: "Ping @someone: the line sits after a long table.",
    target: { type: "extension", name: "com.example/change-requests", component: "spec" },
    context: { goal: "Private task details", workaround: "Secret workaround" },
    ...overrides,
  });

describe("extension targets", () => {
  it("accepts an extension target with a component and marks it as about the spec", async () => {
    const { service } = makeService();
    const { requestId } = await service.submit("user_a", specRequest());
    const status = await service.get("user_a", requestId);
    expect(status.about).toBe("spec");
  });

  it("leaves another extension's target as about the app", async () => {
    const { service } = makeService();
    const { requestId } = await service.submit("user_a", specRequest({ target: { type: "extension", name: "io.modelcontextprotocol/events" } }));
    expect((await service.get("user_a", requestId)).about).toBe("app");
  });

  it("rejects a component on a non-extension target and an extension target without a name", async () => {
    const { service } = makeService();
    await expect(service.submit("user_a", request({ target: { type: "tool", name: "x", component: "spec" } }))).rejects.toThrow(/component/);
    await expect(service.submit("user_a", request({ target: { type: "extension" } }))).rejects.toThrow(/target.name/);
  });
});

describe("UpstreamRelay", () => {
  it("forwards spec requests once, without identity or context, and tells the requester", async () => {
    const { service } = makeService();
    const sink = new FakeSink();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, serverName: "Example" });
    const { requestId } = await service.submit("user_a", specRequest());

    const link = await relay.forward(requestId);
    await relay.forward(requestId);
    expect(link?.ref).toBe("o/r#1");
    expect(sink.forwarded).toHaveLength(1);
    const sent = sink.forwarded[0]!;
    // A sink that is not a maintainers' endpoint may publish what it gets: no name for it.
    expect(sent).not.toHaveProperty("server");
    class EndpointLike extends FakeSink {
      readonly scored = true;
    }
    const endpoint = new EndpointLike();
    const named = new UpstreamRelay({ service, sinks: { [EXT]: endpoint }, serverName: "Example" });
    const again = await service.submit("user_a", specRequest({ idempotencyKey: "named-1", title: "Another one" }));
    await named.forward(again.requestId);
    expect(endpoint.forwarded[0]!.server).toBe("Example");
    expect(JSON.stringify(sent)).not.toContain("user_a");
    expect(JSON.stringify(sent)).not.toContain("Secret workaround");
    expect(sent).not.toHaveProperty("context");

    const status = await service.get("user_a", requestId);
    expect(status.status).toBe("triaged");
    expect(status.message).toContain("https://github.com/o/r/issues/1");
  });

  it("records whether the other place keeps a scorecard, and fills it in for older links", async () => {
    const { service } = makeService();
    class EndpointLike extends FakeSink {
      readonly scored = true;
    }
    class Mirror extends FakeSink {
      readonly scored = false;
    }
    const mirror = new Mirror();
    const endpoint = new EndpointLike();
    const undeclared = new FakeSink();
    const OTHER = "io.example/events";
    const THIRD = "io.example/third";
    const errors: string[] = [];
    const relay = new UpstreamRelay({
      service,
      sinks: { [EXT]: mirror, [OTHER]: endpoint, [THIRD]: undeclared },
      onError: (_e, at) => void errors.push(at),
    });
    const a = await service.submit("user_a", specRequest({ title: "Mirrored" }));
    const b = await service.submit("user_a", specRequest({ title: "Endpoint", target: { type: "extension", name: OTHER } }));
    const u = await service.submit("user_a", specRequest({ title: "Undeclared", target: { type: "extension", name: THIRD } }));
    expect((await relay.forward(a.requestId))?.scored).toBe(false);
    // A scored sink that also gives a public URL is still counted there.
    expect((await relay.forward(b.requestId))?.scored).toBe(true);
    // A sink that does not say leaves the link unknown rather than guess.
    expect((await relay.forward(u.requestId))?.scored).toBeUndefined();
    expect(new GitHubIssueSink({ repo: "example-org/repo", token: "t", apiBase: "https://api.github.example" }).scored).toBe(false);

    // Links stored without scored: classified from the registered sink when it declares one.
    const c = await service.submit("user_a", specRequest({ title: "Old mirror" }));
    const d = await service.submit("user_a", specRequest({ title: "Old endpoint", target: { type: "extension", name: OTHER } }));
    const e = await service.submit("user_a", specRequest({ title: "Old, sink gone", target: { type: "extension", name: "io.example/gone" } }));
    const at = new Date().toISOString();
    await service.setUpstream(c.requestId, { extension: EXT, ref: "o/r#9", url: "https://github.com/o/r/issues/9", forwardedAt: at });
    await service.setUpstream(d.requestId, { extension: OTHER, ref: "crq_9 crt_y", url: "https://endpoint.example/crq_9", forwardedAt: at });
    await service.setUpstream(e.requestId, { extension: "io.example/gone", ref: "crq_8 crt_z", forwardedAt: at });
    expect((await service.serverScorecard()).relayed).toBeUndefined();

    await relay.sync();
    await relay.sync();
    const scoredOf = async (id: string) => (await service.listAll()).items.find((r) => r.requestId === id)?.upstream?.scored;
    expect(await scoredOf(c.requestId)).toBe(false);
    expect(await scoredOf(d.requestId)).toBe(true);
    expect(await scoredOf(e.requestId)).toBeUndefined();
    expect(await scoredOf(u.requestId)).toBeUndefined();
    // Said once per extension, not on every sync.
    expect(errors.filter((x) => x.startsWith("scored:")).sort()).toEqual(["scored:io.example/gone", `scored:${THIRD}`]);
    // Links still unknown: the counts stay out rather than guess.
    expect((await service.serverScorecard()).relayed).toBeUndefined();

    // Once the operator says, the counts come back.
    for (const id of [e.requestId, u.requestId]) {
      const link = (await service.listAll()).items.find((r) => r.requestId === id)!.upstream!;
      await service.setUpstream(id, { ...link, scored: true });
    }
    expect((await service.serverScorecard()).relayed).toBe(4);
  });

  it("fills in scored only on the link it read, not on one replaced meanwhile", async () => {
    const { service } = makeService();
    const { requestId } = await service.submit("user_a", specRequest());
    const at = new Date().toISOString();
    await service.setUpstream(requestId, { extension: EXT, ref: "crq_1 crt_a", forwardedAt: at });
    await service.setUpstream(requestId, { extension: EXT, ref: "crq_2 crt_b", forwardedAt: at });
    expect(await service.classifyUpstream(requestId, { extension: EXT, ref: "crq_1 crt_a" }, true)).toBe(false);
    const link = (await service.listAll()).items[0]!.upstream!;
    expect(link.ref).toBe("crq_2 crt_b");
    expect(link.scored).toBeUndefined();
    expect(await service.classifyUpstream(requestId, { extension: EXT, ref: "crq_2 crt_b" }, true)).toBe(true);
    expect((await service.listAll()).items[0]!.upstream!.scored).toBe(true);
  });

  it("caps how many requests it forwards a day", async () => {
    const { service } = makeService({ dailyCap: 0 });
    const sink = new FakeSink();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, maxPerDay: 1 });
    const a = await service.submit("user_a", specRequest({ title: "One" }));
    const b = await service.submit("user_b", specRequest({ title: "Two" }));
    await relay.forward(a.requestId);
    await expect(relay.forward(b.requestId)).rejects.toThrow(/at most 1/);
    expect(sink.forwarded).toHaveLength(1);
  });

  it("routes by extension, and relays only extensions that have a sink", async () => {
    const { service } = makeService();
    const ours = new FakeSink();
    const events = new FakeSink();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: ours, "io.example/events": events } });
    const a = await service.submit("user_a", specRequest({ target: { type: "extension", name: "io.example/events" } }));
    const b = await service.submit("user_a", specRequest({ target: { type: "extension", name: "io.example/unknown" } }));
    expect((await relay.forward(a.requestId))?.extension).toBe("io.example/events");
    expect(await relay.forward(b.requestId)).toBeNull();
    expect(events.forwarded).toHaveLength(1);
    expect(ours.forwarded).toHaveLength(0);
  });

  it("sends spec requests that target a change_requests tool to extensionId's sink", async () => {
    const { service } = makeService();
    const sink = new FakeSink();
    const without = new UpstreamRelay({ service, sinks: { [EXT]: sink } });
    const { requestId } = await service.submit("user_a", request({ target: { type: "tool", name: "change_requests_list" } }));
    expect(await without.forward(requestId)).toBeNull();
    const withId = new UpstreamRelay({ service, sinks: { [EXT]: sink }, extensionId: EXT });
    expect((await withId.forward(requestId))?.extension).toBe(EXT);
  });

  it("does not take a target name like constructor for a sink, so later requests still go", async () => {
    const { service } = makeService();
    const sink = new FakeSink();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink } });
    for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      const odd = await service.submit("user_a", request({ target: { type: "extension", name }, idempotencyKey: name }));
      expect(await relay.forward(odd.requestId)).toBeNull();
    }
    const valid = await service.submit("user_a", specRequest());
    expect(await relay.forwardPending()).toEqual([valid.requestId]);
    expect(sink.forwarded).toHaveLength(1);
  });

  it("sends only the named target and impact fields, even when a caller adds others", async () => {
    const { service } = makeService();
    const sink = new FakeSink();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink } });
    const { requestId } = await service.submit(
      "user_a",
      specRequest({
        target: { type: "extension", name: EXT, component: "spec", accountEmail: "x@example.com" },
        impact: { blocked: false, severity: "low", internalNote: "secret" },
      }),
    );
    const stored = await service.recordOf(requestId);
    expect(stored.target).toEqual({ type: "extension", name: EXT, component: "spec" });
    expect(stored.impact).toEqual({ blocked: false, severity: "low" });
    await relay.forward(requestId);
    const sent = sink.forwarded[0]!;
    expect(sent.target).toEqual({ type: "extension", name: EXT, component: "spec" });
    expect(sent.impact).toEqual({ blocked: false, severity: "low" });
    expect(JSON.stringify(sent)).not.toContain("x@example.com");
    expect(JSON.stringify(sent)).not.toContain("secret");
  });

  it("drops extra keys from a record stored before they were stripped", () => {
    const sent = upstreamRequest({
      requestId: "crq_old",
      kind: "bug",
      title: "t",
      description: "d",
      createdAt: "2026-01-01T00:00:00.000Z",
      target: { type: "extension", name: EXT, accountEmail: "x@example.com" },
      impact: { frequency: "once", note: "secret" },
    } as never);
    expect(sent.target).toEqual({ type: "extension", name: EXT });
    expect(sent.impact).toEqual({ frequency: "once" });
  });

  it("forwards what was missed once the sink is back", async () => {
    const { service } = makeService();
    const sink = new FakeSink();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink } });
    relay.attach();
    sink.fail = true;
    const a = await service.submit("user_a", specRequest({ title: "One" }));
    const b = await service.submit("user_a", specRequest({ title: "Two" }));
    await service.submit("user_a", request());
    await new Promise((r) => setTimeout(r, 0));
    expect(await relay.forwardPending()).toEqual([]);
    sink.fail = false;
    expect((await relay.forwardPending()).sort()).toEqual([a.requestId, b.requestId].sort());
    expect(await relay.forwardPending()).toEqual([]);
    expect(sink.forwarded).toHaveLength(2);
  });

  it("sends a request about the extension under another vendor prefix to extensionId's sink", async () => {
    const { service } = makeService();
    const sink = new FakeSink();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, extensionId: EXT });
    const { requestId } = await service.submit("user_a", specRequest({ target: { type: "extension", name: "com.other/change-requests" } }));
    expect((await relay.forward(requestId))?.extension).toBe(EXT);
  });

  it("keeps a request that names another extension away from extensionId's sink, whatever it says it is about", async () => {
    const { service } = makeService();
    const sink = new FakeSink();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, extensionId: EXT });
    const { requestId } = await service.submit("user_a", specRequest({ about: "spec", target: { type: "extension", name: "com.other/another-extension" } }));
    expect(await relay.forward(requestId)).toBeNull();
    expect(sink.forwarded).toHaveLength(0);
  });

  it("keeps a request about this server's own implementation, under any identifier for the extension", async () => {
    const { service } = makeService();
    const sink = new FakeSink();
    const NEW = "org.example/change-requests";
    const relay = new UpstreamRelay({ service, sinks: { [NEW]: sink, [EXT]: sink }, extensionId: NEW });
    for (const name of [NEW, EXT, "com.other/change-requests"]) {
      const { requestId } = await service.submit("user_a", specRequest({ about: "app", idempotencyKey: `app-${name}`, target: { type: "extension", name } }));
      expect(await relay.forward(requestId)).toBeNull();
    }
    expect(await relay.forwardPending()).toEqual([]);
    expect(sink.forwarded).toHaveLength(0);
    // Another extension's sink still gets its requests, which are inferred as about the app.
    const other = new FakeSink();
    const relay2 = new UpstreamRelay({ service, sinks: { "com.other/another-extension": other } });
    const { requestId } = await service.submit("user_a", specRequest({ idempotencyKey: "other", target: { type: "extension", name: "com.other/another-extension" } }));
    expect((await relay2.forward(requestId))?.extension).toBe("com.other/another-extension");
  });

  it("records a request about the extension under extensionId even when its own identifier has a sink", async () => {
    const { service } = makeService();
    const NEW = "org.example/change-requests";
    const sink = new FakeSink();
    const relay = new UpstreamRelay({ service, sinks: { [NEW]: sink, [EXT]: sink }, extensionId: NEW });
    const { requestId } = await service.submit("user_a", specRequest());
    const link = await relay.forward(requestId);
    expect(link?.extension).toBe(NEW);
    sink.states.set(link!.ref, { state: "shipped" });
    // The operator later drops the old key: the request still syncs.
    const after = new UpstreamRelay({ service, sinks: { [NEW]: sink }, extensionId: NEW });
    expect((await after.sync()).shipped).toEqual([requestId]);
  });

  it("with no sink under extensionId, keeps every request about the extension, whatever name it uses", async () => {
    const { service } = makeService();
    const NEW = "org.example/change-requests";
    const sink = new FakeSink();
    // The sink under the old identifier only follows links already recorded under it.
    const errors: string[] = [];
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, extensionId: NEW, onError: (_e, at) => void errors.push(at) });
    for (const name of [NEW, EXT]) {
      const { requestId } = await service.submit("user_a", specRequest({ idempotencyKey: `n-${name}`, target: { type: "extension", name } }));
      expect(await relay.forward(requestId)).toBeNull();
    }
    expect(await relay.forwardPending()).toEqual([]);
    expect(sink.forwarded).toHaveLength(0);
    // The operator is told once.
    expect(errors).toEqual([`sinks:${NEW}`]);
    // A callback that throws does not stop the relay.
    const throwing = new UpstreamRelay({ service, sinks: { [EXT]: sink }, extensionId: NEW, onError: () => { throw new Error("down"); } });
    expect(await throwing.forwardPending()).toEqual([]);
    // Without extensionId, a request goes to the sink of the identifier it names.
    const plain = new UpstreamRelay({ service, sinks: { [EXT]: sink } });
    const { requestId } = await service.submit("user_a", specRequest({ idempotencyKey: "plain" }));
    expect((await plain.forward(requestId))?.extension).toBe(EXT);
  });

  it("treats a bare name for the extension as about the spec", async () => {
    const { service } = makeService();
    const sink = new FakeSink();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, extensionId: EXT });
    const { requestId } = await service.submit("user_a", specRequest({ target: { type: "extension", name: "Agent Change Requests" } }));
    expect((await relay.forward(requestId))?.extension).toBe(EXT);
  });

  it("does not forward requests about the app", async () => {
    const { service } = makeService();
    const sink = new FakeSink();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink } });
    const { requestId } = await service.submit("user_a", request());
    expect(await relay.forward(requestId)).toBeNull();
    expect(sink.forwarded).toHaveLength(0);
  });

  it("forwards on submit when attached, and a failing sink never fails the submit", async () => {
    const { service } = makeService();
    const sink = new FakeSink();
    const errors: unknown[] = [];
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, onError: (e) => errors.push(e) });
    const stop = relay.attach();
    await service.submit("user_a", specRequest());
    await new Promise((r) => setTimeout(r, 0));
    expect(sink.forwarded).toHaveLength(1);

    sink.fail = true;
    const second = await service.submit("user_a", specRequest({ title: "Another" }));
    expect(second.status).toBe("received");
    await new Promise((r) => setTimeout(r, 0));
    expect(errors).toHaveLength(1);
    stop();
  });

  it("syncs shipped and declined answers back into the inbox", async () => {
    const { service } = makeService();
    const sink = new FakeSink();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink } });
    const a = await service.submit("user_a", specRequest({ title: "One" }));
    const b = await service.submit("user_a", specRequest({ title: "Two" }));
    const c = await service.submit("user_a", specRequest({ title: "Three" }));
    for (const r of [a, b, c]) await relay.forward(r.requestId);

    sink.states.set("o/r#1", { state: "shipped", url: "https://github.com/o/r/issues/1", at: "2026-01-06T00:00:00.000Z" });
    sink.states.set("o/r#2", { state: "declined", reason: "it is not planned" });
    const report = await relay.sync();
    expect(report).toEqual({ checked: 3, shipped: [a.requestId], declined: [b.requestId], revisions: [] });

    const shipped = await service.get("user_a", a.requestId);
    expect(shipped.status).toBe("shipped");
    expect(shipped.resolution).toEqual({ availability: "all", changelogUri: "https://github.com/o/r/issues/1" });
    expect((await service.get("user_a", b.requestId)).status).toBe("declined");
    expect((await service.get("user_a", c.requestId)).status).toBe("triaged");

    // Terminal requests are not polled again.
    expect((await relay.sync()).checked).toBe(1);
  });
});

describe("GitHubIssueSink", () => {
  it("files an issue and reads its state", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const replies: unknown[] = [
      { number: 7, html_url: "https://github.com/o/r/issues/7", state: "open" },
      { number: 7, html_url: "https://github.com/o/r/issues/7", state: "closed", state_reason: "completed", closed_at: "2026-02-01T00:00:00Z" },
      { number: 7, html_url: "https://github.com/o/r/issues/7", state: "closed", state_reason: "not_planned" },
    ];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(replies.shift()), { status: 200 });
    }) as unknown as typeof fetch;
    const sink = new GitHubIssueSink({ repo: "o/r", token: "t", apiBase: "https://api.github.example", fetch: fakeFetch });

    const sent = await sink.forward({
      requestId: "crq_1",
      kind: "friction",
      title: "Hi @team",
      description: "Line one\nLine two",
      submittedAt: "2026-01-01T00:00:00Z",
    });
    expect(sent).toEqual({ ref: "o/r#7", url: "https://github.com/o/r/issues/7" });
    expect(calls[0]!.url).toBe("https://api.github.example/repos/o/r/issues");
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body.title).toBe("Hi @​team");
    expect(body.labels).toEqual(["agent-change-request"]);

    expect(await sink.poll("o/r#7")).toEqual({ state: "shipped", url: "https://github.com/o/r/issues/7", at: "2026-02-01T00:00:00Z" });
    expect((await sink.poll("o/r#7")).state).toBe("declined");
  });

  it("quotes agent text and neutralizes mentions in the body", () => {
    const body = issueBody({
      requestId: "crq_1",
      kind: "bug",
      title: "t",
      description: "cc @maintainers\nsecond",
      target: { type: "extension", name: "com.example/change-requests", component: "client-sdk" },
      submittedAt: "2026-01-01T00:00:00Z",
    });
    expect(body).toContain("> cc @​maintainers\n> second");
    expect(body).toContain("`extension / com.example/change-requests / client-sdk`");
  });
});

describe("revision check", () => {
  class RevisionSink extends FakeSink {
    asked: string[] = [];
    list: { version: string; type: string; breaking: boolean; summary: string }[] = [];
    async revisionsSince(since: string) {
      this.asked.push(since);
      return this.list;
    }
  }

  it("asks the extension's sink from this package's revision and reports newer ones on sync", async () => {
    const { service } = makeService();
    const sink = new RevisionSink();
    const told: string[] = [];
    let clock = Date.parse("2027-01-01T00:00:00Z");
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, extensionId: EXT, onRevisions: (n) => void told.push(n.latest), now: () => new Date(clock) });

    expect((await relay.sync()).revisions).toEqual([]);
    expect(sink.asked).toEqual([SPEC_VERSION]);
    expect(told).toEqual([]);

    // Hourly syncs with nothing new to read leave the feed alone for a week (SEP section 1).
    for (let hour = 1; hour <= 167; hour += 1) {
      clock += 3_600_000;
      await relay.sync();
    }
    expect(sink.asked).toHaveLength(1);
    clock += 3_600_000;

    sink.list = [
      { version: "2099.01.02", type: "changed", breaking: true, summary: "A rule changed." },
      { version: "2099.01.02", type: "added", breaking: false, summary: "A field was added." },
    ];
    const report = await relay.sync();
    expect(report.revisions).toEqual([{ extension: EXT, implemented: SPEC_VERSION, latest: "2099.01.02", breaking: 1, revisions: sink.list }]);
    expect(told).toEqual(["2099.01.02"]);

    // The operator is told again about weekly, not on every sync, and force reads now.
    clock += 3_600_000;
    expect((await relay.sync()).revisions).toEqual([]);
    expect(await relay.checkRevisions({ force: true })).toHaveLength(1);
    expect(told).toHaveLength(2);
  });

  it("leaves the check due when telling the operator fails, and tells them on the next sync", async () => {
    const { service } = makeService();
    const sink = new RevisionSink();
    sink.list = [{ version: "2099.01.02", type: "changed", breaking: false, summary: "A rule changed." }];
    const told: string[] = [];
    const errors: string[] = [];
    let down = true;
    let clock = Date.parse("2027-01-01T00:00:00Z");
    const relay = new UpstreamRelay({
      service,
      sinks: { [EXT]: sink },
      extensionId: EXT,
      now: () => new Date(clock),
      onError: (e) => void errors.push(String((e as Error).message)),
      onRevisions: (n) => {
        if (down) throw new Error("channel down");
        told.push(n.latest);
      },
    });

    await relay.sync();
    expect(told).toEqual([]);
    expect(errors).toEqual(["channel down"]);

    // An hour later, not a week: the failed notice did not count as a check.
    clock += 3_600_000;
    down = false;
    await relay.sync();
    expect(told).toEqual(["2099.01.02"]);
    expect(sink.asked).toHaveLength(2);

    // Once told, the weekly pace is back.
    clock += 3_600_000;
    await relay.sync();
    expect(sink.asked).toHaveLength(2);
  });

  it("keeps the time of its last check wherever the host says, so a host with no memory still checks weekly", async () => {
    const { service } = makeService();
    const kept = new Map<string, { at: string; latest?: string }>();
    const state = { get: (e: string) => kept.get(e), set: (e: string, c: { at: string; latest?: string }) => void kept.set(e, c) };
    const sink = new RevisionSink();
    // A new relay per run, as on a host that starts fresh each time.
    const run = () => new UpstreamRelay({ service, sinks: { [EXT]: sink }, extensionId: EXT, revisionState: state }).sync();
    await run();
    await run();
    await run();
    expect(sink.asked).toHaveLength(1);
    expect(kept.get(EXT)?.at).toBeTruthy();
  });

  it("keeps the revision check through wrapSink, and says once when a hand-written wrapper drops it", async () => {
    const { service } = makeService();
    const inner = new RevisionSink();
    const forwarded: string[] = [];
    const wrapped = wrapSink(inner, {
      forward: async (request) => {
        forwarded.push(request.title);
        return inner.forward(request);
      },
    });
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: wrapped }, extensionId: EXT });
    await relay.checkRevisions();
    expect(inner.asked).toEqual([SPEC_VERSION]);
    const { requestId } = await service.submit("user_a", specRequest());
    await relay.forward(requestId);
    expect(forwarded).toHaveLength(1);

    const bare: UpstreamSink = { forward: (r) => inner.forward(r), poll: (ref) => inner.poll(ref) };
    const errors: string[] = [];
    const silent = new UpstreamRelay({ service, sinks: { [EXT]: bare }, extensionId: EXT, onError: (e, id) => errors.push(`${id} ${(e as Error).message}`) });
    await silent.sync();
    await silent.sync();
    // It also says once that the wrapper does not say whether the place keeps a scorecard.
    const revisions = errors.filter((x) => x.startsWith("revisions:"));
    expect(revisions).toHaveLength(1);
    expect(revisions[0]).toContain(`revisions:${EXT}`);
    expect(revisions[0]).toContain("wrapSink");
    expect(errors.filter((x) => x.startsWith("scored:"))).toHaveLength(1);
  });

  it("uses the operator's own revision, skips extensions with none, and can be turned off", async () => {
    const { service } = makeService();
    const own = new RevisionSink();
    const other = new RevisionSink();
    const off = new RevisionSink();
    const relay = new UpstreamRelay({
      service,
      sinks: { [EXT]: own, "com.example/other": other, "com.example/off": off },
      extensionId: "com.example/off",
      implemented: { [EXT]: "2026.12.03", "com.example/off": false },
    });
    await relay.checkRevisions();
    expect(own.asked).toEqual(["2026.12.03"]);
    expect(other.asked).toEqual([]);
    expect(off.asked).toEqual([]);
  });

  it("does not record a revision an answer named as told while the feed does not show it yet", async () => {
    const { service } = makeService();
    const sink = new RevisionSink() as RevisionSink & { takeRevision?: () => string | undefined };
    let named: string | undefined = "2099.01.02";
    sink.takeRevision = () => named;
    const kept = new Map<string, { at: string; latest?: string }>();
    const state = { get: (e: string) => kept.get(e), set: (e: string, c: { at: string; latest?: string }) => void kept.set(e, c) };
    const told: string[] = [];
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, extensionId: EXT, revisionState: state, onRevisions: (n) => void told.push(n.latest) });
    // The answer names 2099.01.02, but its entries are not on the feed yet.
    await relay.checkRevisions();
    expect(kept.get(EXT)?.latest).toBeUndefined();
    expect(told).toEqual([]);
    // Once they are, the next sync reads them and tells the operator.
    sink.list = [{ version: "2099.01.02", type: "changed", breaking: true, summary: "A rule changed." }];
    named = "2099.01.02";
    await relay.checkRevisions();
    expect(told).toEqual(["2099.01.02"]);
    expect(kept.get(EXT)?.latest).toBe("2099.01.02");
  });

  it("reports a failed check through onError and still returns the sync report", async () => {
    const { service } = makeService();
    const sink = new RevisionSink();
    sink.revisionsSince = async () => { throw new Error("feed down"); };
    const errors: string[] = [];
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, extensionId: EXT, onError: (_e, id) => errors.push(id) });
    expect((await relay.sync()).revisions).toEqual([]);
    expect(errors).toEqual([`revisions:${EXT}`]);
  });
});

describe("ChangeRequestsEndpointSink", () => {
  /** The maintainers' side: a server that speaks the extension and accepts anonymous callers. */
  async function maintainers(anonymous = true) {
    const server = new McpServer({ name: "maintainers", version: "1.0.0" });
    const installed = installChangeRequests(server, {
      appName: "Maintainers",
      extensionId: EXT,
      getPrincipal: () => null,
      anonymous,
    });
    const client = new Client({ name: "relay", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const call = (method: string, params: Record<string, unknown>) =>
      client.request({ method, params } as never, ResultSchema) as Promise<Record<string, unknown>>;
    return { upstream: installed.service, call };
  }

  it("reads the maintainers' changes feed for revisions newer than the one implemented", async () => {
    const { upstream, call } = await maintainers();
    for (const [version, type, summary] of [["2026.01.01", "added", "First."], ["2026.02.01", "changed", "Second,\nover two lines."], ["2026.02.01", "removed", "Third."]] as const) {
      await upstream.publishChange({ version, type, summary });
    }
    const sink = new ChangeRequestsEndpointSink({ call });
    const newer = await sink.revisionsSince("2026.01.01");
    expect(newer.map((r) => [r.version, r.type, r.breaking, r.summary])).toEqual([
      ["2026.02.01", "removed", true, "Third."],
      ["2026.02.01", "changed", false, "Second, over two lines."],
    ]);
    expect(await sink.revisionsSince("2026.02.01")).toEqual([]);

    const { service } = makeService();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, extensionId: EXT, implemented: { [EXT]: "2026.01.01" } });
    const [notice] = (await relay.sync()).revisions;
    expect(notice).toMatchObject({ extension: EXT, implemented: "2026.01.01", latest: "2026.02.01", breaking: 1 });
  });

  it("follows a request the maintainers mark duplicate, instead of telling the requester it was declined", async () => {
    const { upstream, call } = await maintainers();
    const { service } = makeService();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: new ChangeRequestsEndpointSink({ call }) }, serverName: "Example" });
    const original = await call("changeRequests/submit", { kind: "feature_request", title: "Earlier", description: "Filed first.", idempotencyKey: "k1-6f1e2d3c4b5a69788796a5b4c3d2e1f0" });
    const mine = await service.submit("user_a", specRequest({ title: "Mine" }));
    await relay.forward(mine.requestId);
    const relayed = (await upstream.listAll()).items.find((r) => r.title === "Mine")!;

    await upstream.transition(relayed.requestId, { status: "duplicate", duplicateOf: original.requestId as string });
    await relay.sync();
    expect((await service.get("user_a", mine.requestId)).status).toBe("triaged");

    await upstream.transition(original.requestId as string, { status: "shipped", resolution: { availability: "all", changelogUri: "https://example.com/changelog" } });
    await relay.sync();
    const now = await service.get("user_a", mine.requestId);
    expect(now.status).toBe("shipped");
    expect(now.resolution?.changelogUri).toBe("https://example.com/changelog");
    // The relaying server's own check reaches the maintainers through the duplicate's ticket.
    expect(await relay.confirmUpstream(mine.requestId, { outcome: "pass", evidence: "replay" })).toBe(true);
  });

  it("dates a request merged into one that shipped by the original's own time, not by the poll", async () => {
    const call = async () => ({
      requestId: "crq_1",
      status: "duplicate",
      original: { status: "shipped", updatedAt: "2026-07-01T09:20:00.000Z", resolution: { availability: "all" } },
    });
    const sink = new ChangeRequestsEndpointSink({ call });
    expect(await sink.poll("crq_1 ticket")).toEqual({ state: "shipped", at: "2026-07-01T09:20:00.000Z" });
  });

  it("names the relaying server only when its operator set a name, and never in the key or to a caller", async () => {
    const { upstream, call } = await maintainers();
    const { service } = makeService();
    const sent: Record<string, unknown>[] = [];
    const spy: typeof call = async (method, params) => {
      if (method === "changeRequests/submit") sent.push(params);
      return call(method, params);
    };
    const named = new UpstreamRelay({ service, sinks: { [EXT]: new ChangeRequestsEndpointSink({ call: spy }) }, serverName: "Example MCP" });
    const quiet = new UpstreamRelay({ service, sinks: { [EXT]: new ChangeRequestsEndpointSink({ call: spy }) } });
    const a = await service.submit("user_a", specRequest({ title: "Labelled" }));
    const b = await service.submit("user_a", specRequest({ title: "Unlabelled" }));
    await named.forward(a.requestId);
    await quiet.forward(b.requestId);

    expect(sent[0]!.relayedBy).toBe("Example MCP");
    expect(sent[1]).not.toHaveProperty("relayedBy");
    for (const params of sent) expect(String(params.idempotencyKey)).not.toContain("Example");

    const stored = (await upstream.listAll()).items;
    const labelled = stored.find((r) => r.title === "Labelled")!;
    expect(labelled.relayedBy).toBe("Example MCP");
    expect(stored.find((r) => r.title === "Unlabelled")!.relayedBy).toBeUndefined();
    // The label is for the maintainers' own view: no caller reads it back, and the scorecard has no names.
    expect(JSON.stringify(await upstream.get(null, labelled.requestId, labelled.ticket))).not.toContain("Example MCP");
    expect(JSON.stringify(await upstream.serverScorecard())).not.toContain("Example MCP");
    // The relaying server's scorecard says how many requests it passed on.
    const card = await service.serverScorecard();
    expect(card.relayed).toBe(2);
    expect(card.byTarget.extension).toEqual({ requests: 2, shipped: 0, relayed: 2, relayedShipped: 0 });

    // The key is a digest: the same request repeats it, and two relays whose local ids
    // and times match still get different keys for different requests.
    const base = { requestId: "crq_1", kind: "bug" as const, title: "A", description: "First.", submittedAt: "2026-01-01T00:00:00.000Z" };
    expect(relayKey(base)).toBe(relayKey({ ...base, server: "Example MCP" }));
    // Two relays whose ids and words match but whose targets differ do not share a key.
    const targeted = { ...base, target: { type: "extension" as const, name: "com.example/change-requests", component: "Section 3" } };
    expect(relayKey(targeted)).not.toBe(relayKey(base));
    expect(relayKey(targeted)).not.toBe(relayKey({ ...targeted, target: { ...targeted.target, component: "Section 13" } }));
    expect(relayKey(targeted)).toBe(relayKey({ ...targeted, target: { component: "Section 3", name: "com.example/change-requests", type: "extension" as const } }));
    // A name the receiver would refuse is cleaned up, not sent as it is.
    expect(relayLabel("Example\nMCP\t ")).toBe("Example MCP");
    expect(relayLabel("Half\ud83d")).toBe("Half");
    expect(relayLabel(" \n ")).toBeUndefined();
    expect(relayKey(base)).not.toBe(relayKey({ ...base, title: "B" }));
    expect(relayKey(base)).toMatch(/^relay:[0-9a-f]{64}$/);
    // The relay's own key is random and kept with the request: the requester, who knows
    // every field of their own request, cannot work it out and claim the relay's ticket.
    const kept = (await service.recordOf(a.requestId)).relayKey;
    expect(kept).toMatch(/^relay:[0-9a-f]{64}$/);
    expect(String(sent[0]!.idempotencyKey)).toBe(kept);
    expect(kept).not.toBe(relayKey({ requestId: a.requestId, kind: "friction", title: "Labelled", description: "Ping @someone: the line sits after a long table.", target: { type: "extension", name: "com.example/change-requests", component: "spec" }, submittedAt: (await service.recordOf(a.requestId)).createdAt }));
    expect(await service.relayKeyFor(a.requestId)).toBe(kept);
    expect(JSON.stringify(await service.get("user_a", a.requestId))).not.toContain(kept!);
    expect(JSON.stringify(await service.list("user_a"))).not.toContain("relay:");
    // A long name is cut on a whole character, never through an emoji.
    expect(relayLabel(`${"x".repeat(99)}😀`)).toBe("x".repeat(99));
    expect(relayLabel(`${"x".repeat(98)}😀`)).toBe(`${"x".repeat(98)}😀`);
    // A label the endpoint cannot keep is dropped, and the request is still taken: a relay
    // on an older version may send one cut through an emoji or ending in a line break.
    const labelOf = async (title: string) => (await upstream.listAll()).items.find((r) => r.title === title)!.relayedBy;
    const odd = { kind: "feature_request", description: "Odd label." };
    await upstream.submit(null, { ...odd, title: "Half", idempotencyKey: "h1-6f1e2d3c4b5a69788796a5b4c3d2e1f0", relayedBy: "x\ud83d" });
    await upstream.submit(null, { ...odd, title: "Two lines", idempotencyKey: "h2-6f1e2d3c4b5a69788796a5b4c3d2e1f0", relayedBy: "Example\nMCP" });
    await upstream.submit(null, { ...odd, title: "Long", idempotencyKey: "h3-6f1e2d3c4b5a69788796a5b4c3d2e1f0", relayedBy: "x".repeat(101) });
    await upstream.submit(null, { ...odd, title: "Edges", idempotencyKey: "h4-6f1e2d3c4b5a69788796a5b4c3d2e1f0", relayedBy: "\nExample\t" });
    expect([await labelOf("Half"), await labelOf("Two lines"), await labelOf("Long"), await labelOf("Edges")]).toEqual([undefined, undefined, undefined, "Example"]);

    // A blank name is no name, and the label is one trimmed line.
    const blank = new UpstreamRelay({ service, sinks: { [EXT]: new ChangeRequestsEndpointSink({ call: spy }) }, serverName: "  " });
    const c = await service.submit("user_a", specRequest({ title: "Blank" }));
    await blank.forward(c.requestId);
    expect(sent[2]).not.toHaveProperty("relayedBy");
    const direct = { kind: "feature_request", title: "Direct", description: "Filed here.", idempotencyKey: "d1-6f1e2d3c4b5a69788796a5b4c3d2e1f0" };
    await upstream.submit(null, { ...direct, relayedBy: "  Example MCP  " });
    expect((await upstream.listAll()).items.find((r) => r.title === "Direct")!.relayedBy).toBe("Example MCP");
    // The caller's own object is left as it was, even a frozen one.
    const frozen = Object.freeze({ ...direct, idempotencyKey: "d5-6f1e2d3c4b5a69788796a5b4c3d2e1f0", title: "Frozen", relayedBy: " Example " });
    await upstream.submit(null, frozen);
    expect(frozen.relayedBy).toBe(" Example ");
    await upstream.submit(null, { ...direct, idempotencyKey: "d3-6f1e2d3c4b5a69788796a5b4c3d2e1f0", title: "Blank label", relayedBy: "   " });
    expect((await upstream.listAll()).items.find((r) => r.title === "Blank label")!.relayedBy).toBeUndefined();
  });

  it("confirms a relayed fix upstream with the ticket, and the maintainers' scorecard counts it as unknown", async () => {
    const { upstream, call } = await maintainers();
    const { service } = makeService();
    const sink = new ChangeRequestsEndpointSink({ call });
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, serverName: "Example" });
    const a = await service.submit("user_a", specRequest({ title: "One" }));
    const b = await service.submit("user_a", specRequest({ title: "Two" }));
    await relay.forward(a.requestId);
    await relay.forward(b.requestId);
    const byTitle = (t: string) => upstream.listAll().then((p) => p.items.find((r) => r.title === t)!);
    const one = byTitle("One");
    const two = byTitle("Two");
    const shipped = { status: "shipped" as const, resolution: { availability: "all" as const, changelogUri: "https://example.com/changelog" } };

    // Before it ships there is nothing to confirm.
    await expect(relay.confirmUpstream(a.requestId, { outcome: "pass" })).rejects.toThrow(/shipped/);
    await upstream.transition((await one).requestId, shipped);
    await upstream.transition((await two).requestId, shipped);

    // Anonymous and unconfirmed: nobody could have confirmed these, so they are set aside.
    expect((await upstream.serverScorecard()).confirmations).toMatchObject({ pass: 0, unconfirmed: 0, ineligible: 2 });

    expect(await relay.confirmUpstream(a.requestId, { outcome: "pass", evidence: "replay", testedVersion: "1.2.3", note: "Our tests pass." })).toBe(true);
    const stored = (await upstream.listAll()).items.find((r) => r.title === "One")!;
    expect(stored.confirmations.at(-1)).toMatchObject({ outcome: "pass", evidence: "replay", testedVersion: "1.2.3", note: "Our tests pass." });
    expect(JSON.stringify(stored)).not.toContain("user_a");
    const card = (await upstream.serverScorecard()).confirmations;
    expect(card).toMatchObject({ pass: 1, fail: 0, unconfirmed: 0, ineligible: 1 });
    expect(card.byRelationship.unknown).toEqual({ pass: 1, fail: 0 });

    // A request that was never relayed, and a sink that cannot confirm.
    const local = await service.submit("user_a", request());
    expect(await relay.confirmUpstream(local.requestId, { outcome: "pass" })).toBe(false);
    expect(await relay.confirmUpstream("crq_missing", { outcome: "pass" })).toBe(false);
  });

  it("refuses a wrong ticket like an unknown request, and bounds how often a ticket confirms", async () => {
    const { upstream, call } = await maintainers();
    const filed = await call("changeRequests/submit", { ...specRequest(), context: undefined });
    await upstream.transition(filed.requestId as string, { status: "shipped", resolution: { availability: "all" } });
    const confirm = (ticket: unknown) => call("changeRequests/confirm", { requestId: filed.requestId, ticket, outcome: "fail" });
    await expect(confirm("crt_wrong")).rejects.toMatchObject({ data: { reason: "not_found" } });
    await expect(call("changeRequests/confirm", { requestId: filed.requestId, outcome: "pass" })).rejects.toMatchObject({ data: { reason: "unauthenticated" } });
    for (let i = 0; i < 10; i += 1) await confirm(filed.ticket);
    await expect(confirm(filed.ticket)).rejects.toMatchObject({ data: { reason: "rate_limited" } });
  });

  it("skips the feed when an answer it just read names a revision no newer than its own", async () => {
    const { upstream, call } = await maintainers();
    await upstream.publishChange({ version: "2099.01.01", type: "added", summary: "Later." });
    const methods: string[] = [];
    const counted = (method: string, params: Record<string, unknown>) => {
      methods.push(method);
      return call(method, params);
    };
    let clock = Date.parse("2027-01-01T00:00:00Z");
    const sink = new ChangeRequestsEndpointSink({ call: counted, now: () => new Date(clock) });
    const { service } = makeService();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: sink }, extensionId: EXT, now: () => new Date(clock) });
    const { requestId } = await service.submit("user_a", specRequest());
    await relay.forward(requestId);

    // The endpoint's answers carry its revision, which is this package's own.
    expect((await relay.sync()).revisions).toEqual([]);
    expect(methods).toEqual(["changeRequests/submit", "changeRequests/get"]);

    // With nothing read since, the relay asks the feed once the week is up.
    methods.length = 0;
    await service.transition(requestId, { status: "declined", message: "Closed here." });
    expect((await relay.sync()).revisions).toEqual([]);
    expect(methods).toEqual([]);
    clock += 7 * 24 * 3_600_000;
    expect((await relay.sync()).revisions.map((n) => n.latest)).toEqual(["2099.01.01"]);
    expect(methods).toEqual(["changeRequests/changes"]);

    // A server that implements an older revision is told by the answer itself.
    const behind = new UpstreamRelay({ service, sinks: { [EXT]: sink }, extensionId: EXT, implemented: { [EXT]: "2026.01.01" } });
    const again = await service.submit("user_a", specRequest({ title: "Another" }));
    await behind.forward(again.requestId);
    expect((await behind.sync()).revisions).toHaveLength(1);
  });

  it("relays with no credential and carries the maintainers' answer back", async () => {
    const { upstream, call } = await maintainers();
    const { service } = makeService();
    const relay = new UpstreamRelay({ service, sinks: { [EXT]: new ChangeRequestsEndpointSink({ call }) }, serverName: "Example" });
    const a = await service.submit("user_a", specRequest({ title: "One" }));
    const b = await service.submit("user_a", specRequest({ title: "Two" }));
    await relay.forward(a.requestId);
    await relay.forward(b.requestId);

    const received = (await upstream.listAll()).items;
    expect(received.map((r) => r.title).sort()).toEqual(["One", "Two"]);
    expect(received.every((r) => r.anonymous && !r.context)).toBe(true);
    expect(JSON.stringify(received)).not.toContain("user_a");

    // The requester sees that it was relayed, but never the ticket.
    const relayed = await service.get("user_a", a.requestId);
    expect(relayed.status).toBe("triaged");
    const ticket = received[0]!.ticket!;
    expect(JSON.stringify(relayed)).not.toContain(ticket);

    const one = received.find((r) => r.title === "One")!;
    const two = received.find((r) => r.title === "Two")!;
    await upstream.transition(one.requestId, {
      status: "shipped",
      resolution: { availability: "all", changelogUri: "https://example.com/changes#1" },
    });
    await upstream.transition(two.requestId, { status: "declined", message: "Out of scope for version 1." });
    expect(await relay.sync()).toEqual({ checked: 2, shipped: [a.requestId], declined: [b.requestId], revisions: [] });
    expect((await service.get("user_a", a.requestId)).resolution).toEqual({
      availability: "all",
      changelogUri: "https://example.com/changes#1",
    });
    expect((await service.get("user_a", b.requestId)).message).toContain("Out of scope for version 1.");
  });

  it("files once when a forward is retried", async () => {
    const { upstream, call } = await maintainers();
    const sink = new ChangeRequestsEndpointSink({ call });
    const req = { requestId: "crq_1", kind: "bug" as const, title: "t", description: "d", submittedAt: "2026-01-01T00:00:00Z" };
    const first = await sink.forward(req);
    expect(await sink.forward(req)).toEqual(first);
    expect((await upstream.listAll()).items).toHaveLength(1);
  });

  it("fails clearly when the endpoint does not accept anonymous callers", async () => {
    const { call } = await maintainers(false);
    const sink = new ChangeRequestsEndpointSink({ call });
    await expect(
      sink.forward({ requestId: "crq_1", kind: "bug", title: "t", description: "d", submittedAt: "2026-01-01T00:00:00Z" }),
    ).rejects.toThrow();
  });
});
