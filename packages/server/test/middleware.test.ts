import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { LATEST_PROTOCOL_VERSION, ResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { SPEC_VERSION } from "../src/types.js";
import { describe, expect, it } from "vitest";
import { installChangeRequests, type ChangeRequestsOptions } from "../src/middleware.js";
import { request, shippedResolution } from "./helpers.js";

const EXT = "com.example/change-requests";

async function session(options: Partial<ChangeRequestsOptions> = {}, clientCaps: Record<string, unknown> = {}) {
  const server = new McpServer({ name: "demo", version: "1.0.0" });
  const installed = installChangeRequests(server, {
    appName: "Demo",
    extensionId: EXT,
    getPrincipal: () => "user_a",
    ...options,
  });
  server.registerTool("ping_app", { description: "An app tool." }, async () => ({ content: [{ type: "text" as const, text: "pong" }] }));
  const client = new Client({ name: "agent", version: "1.0.0" }, { capabilities: clientCaps });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = (method: string, params: Record<string, unknown> = {}) =>
    client.request({ method, params } as never, ResultSchema) as Promise<Record<string, any>>;
  return { ...installed, client, call };
}

describe("installChangeRequests", () => {
  it("advertises the settings object under capabilities.extensions", async () => {
    const { client } = await session({ policyUri: "https://example.com/policy" });
    expect((client.getServerCapabilities() as any).extensions[EXT]).toEqual({
      kinds: ["bug", "friction", "missing_capability", "feature_request"],
      acceptanceTests: true,
      events: false,
      anonymous: false,
      changes: true,
      specVersion: SPEC_VERSION,
      policyUri: "https://example.com/policy",
    });
  });

  it("answers server/discover with what initialize advertises, the extension included", async () => {
    const { client, call } = await session({ policyUri: "https://example.com/policy" });
    const found = await call("server/discover");
    expect(found.resultType).toBe("complete");
    expect(found.supportedVersions).toContain(LATEST_PROTOCOL_VERSION);
    expect(found.capabilities.extensions[EXT]).toEqual((client.getServerCapabilities() as any).extensions[EXT]);
    // The host's own capabilities are there too: the app registered a tool.
    expect(found.capabilities.tools).toBeDefined();
    expect(found._meta).toEqual({ "io.modelcontextprotocol/serverInfo": { name: "demo", version: "1.0.0" } });
    // MCP's caching hints, which a discovery answer must carry.
    expect([found.ttlMs, found.cacheScope]).toEqual([300_000, "private"]);
    expect((await (await session({ discoverTtlMs: 0 })).call("server/discover")).ttlMs).toBe(0);
  });

  it("tells a client on a protocol version it does not speak which ones it does", async () => {
    const { call } = await session();
    const asking = (version: string) => call("server/discover", { _meta: { "io.modelcontextprotocol/protocolVersion": version } });
    await expect(asking("2026-07-28")).rejects.toMatchObject({ code: -32022, data: { requested: "2026-07-28", supported: expect.arrayContaining([LATEST_PROTOCOL_VERSION]) } });
    expect((await asking(LATEST_PROTOCOL_VERSION)).capabilities.extensions[EXT]).toBeDefined();
  });

  it("leaves a server/discover handler the host registered alone, and can be turned off", async () => {
    const server = new McpServer({ name: "demo", version: "1.0.0" });
    server.server.setRequestHandler(z.object({ method: z.literal("server/discover"), params: z.any().optional() }), async () => ({ own: true }) as never);
    installChangeRequests(server, { appName: "Demo", extensionId: EXT, getPrincipal: () => "user_a" });
    const client = new Client({ name: "agent", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    expect(await client.request({ method: "server/discover", params: {} } as never, ResultSchema)).toMatchObject({ own: true });

    // A host that answers every unknown method with a fallback handler keeps that answer.
    const viaFallback = new McpServer({ name: "demo", version: "1.0.0" });
    viaFallback.server.fallbackRequestHandler = async () => ({ fallback: true }) as never;
    installChangeRequests(viaFallback, { appName: "Demo", extensionId: EXT, getPrincipal: () => "user_a" });
    const other = new Client({ name: "agent", version: "1.0.0" });
    const [c, d] = InMemoryTransport.createLinkedPair();
    await Promise.all([viaFallback.connect(c), other.connect(d)]);
    expect(await other.request({ method: "server/discover", params: {} } as never, ResultSchema)).toMatchObject({ fallback: true });

    const { call } = await session({ discover: false });
    await expect(call("server/discover")).rejects.toThrow(/not found/i);
  });

  it("keeps only list and get quiet for markSeen: false; other methods still carry the reminder", async () => {
    const { call, service } = await session();
    const submitted = await call("changeRequests/submit", request({ idempotencyKey: "quiet-k1" }));
    const requestId = submitted.requestId as string;
    await service.transition(requestId, { status: "shipped", resolution: shippedResolution });
    // Collected without a notice, so the reminder to confirm is due on the next call.
    await service.list("user_a");
    const other = await call("changeRequests/submit", request({ idempotencyKey: "quiet-k2", markSeen: false, target: { type: "tool", name: "y" } }));
    expect(other._meta).toEqual({ [EXT]: { unconfirmed: 1, specVersion: SPEC_VERSION } });
  });

  it("answers the five methods and puts the update count in _meta", async () => {
    const { call, service } = await session();
    const submitted = await call("changeRequests/submit", request({ idempotencyKey: "k1" }));
    expect(submitted).toMatchObject({ status: "received", duplicateOf: null, demand: 1 });
    const requestId = submitted.requestId as string;

    expect(await call("changeRequests/get", { requestId })).toMatchObject({ requestId, status: "received" });
    await service.transition(requestId, { status: "shipped", resolution: shippedResolution });

    const another = await call("changeRequests/submit", request({ idempotencyKey: "k0", target: { type: "tool", name: "x" } }));
    expect(another._meta).toEqual({ [EXT]: { updates: 1, specVersion: SPEC_VERSION } });
    // markSeen: false reads without collecting the update.
    const peeked = await call("changeRequests/list", { status: ["shipped"], markSeen: false });
    expect(peeked._meta).toEqual({ [EXT]: { updates: 1, specVersion: SPEC_VERSION } });
    expect((await call("changeRequests/get", { requestId, markSeen: false }))._meta).toEqual({ [EXT]: { updates: 1, specVersion: SPEC_VERSION } });
    const listed = await call("changeRequests/list", { status: ["shipped"] });
    expect(listed.requests).toHaveLength(1);
    // Reading the inbox cleared the update; the reminder to confirm takes its place.
    expect(listed._meta).toEqual({ [EXT]: { unconfirmed: 1, specVersion: SPEC_VERSION } });
    await expect(call("changeRequests/list", { remind: true })).rejects.toMatchObject({ code: -32602 });

    const confirmed = await call("changeRequests/confirm", { requestId, outcome: "pass" });
    expect(confirmed.confirmation).toMatchObject({ outcome: "pass" });
    expect(confirmed._meta).toEqual({ [EXT]: { specVersion: SPEC_VERSION } });

    const other = await call("changeRequests/submit", request({ idempotencyKey: "k2" }));
    expect(await call("changeRequests/withdraw", { requestId: other.requestId })).toMatchObject({ status: "withdrawn" });
    await expect(call("changeRequests/withdraw", { requestId: other.requestId })).rejects.toMatchObject({
      code: -32602,
      data: { reason: "terminal_status" },
    });
    await expect(call("changeRequests/get", {})).rejects.toMatchObject({ code: -32602 });
  });

  it("adds the update notice to app tools registered after it", async () => {
    const { client, call, service } = await session();
    const { requestId } = await call("changeRequests/submit", request());
    await service.transition(requestId, { status: "triaged" });
    const result = (await client.callTool({ name: "ping_app", arguments: {} })) as any;
    expect(result._meta).toEqual({ [EXT]: { updates: 1 } });
    expect(result.content.at(-1).text).toBe("Note from Demo: 1 of your change requests has an update. Call change_requests_list to see them.");
  });

  it("hides the legacy submit tool only from clients that advertise the extension", async () => {
    const plain = await session();
    expect((await plain.client.listTools()).tools.map((t) => t.name)).toContain("change_requests_submit");
    const ext = await session({}, { extensions: { [EXT]: {} } });
    expect(ext.clientSupports()).toBe(true);
    expect((await ext.client.listTools()).tools.map((t) => t.name)).not.toContain("change_requests_submit");
    const none = await session({ legacyTools: false });
    expect((await none.client.listTools()).tools.map((t) => t.name)).toEqual(["ping_app"]);
  });

  it("keeps advertising an alias while clients move to the extension's own identifier", async () => {
    const OWN = "org.agentchangerequests/change-requests";
    const { client, call, service } = await session({ extensionId: OWN, extensionAliases: [EXT, OWN] });
    const extensions = (client.getServerCapabilities() as any).extensions;
    expect(Object.keys(extensions)).toEqual([OWN, EXT]);
    expect(extensions[EXT]).toEqual(extensions[OWN]);
    expect((await call("server/discover")).capabilities.extensions[EXT]).toEqual(extensions[OWN]);

    const { requestId } = await call("changeRequests/submit", request());
    await service.transition(requestId, { status: "triaged" });
    const tool = (await client.callTool({ name: "ping_app", arguments: {} })) as any;
    expect(tool._meta).toEqual({ [OWN]: { updates: 1 }, [EXT]: { updates: 1 } });
    const another = await call("changeRequests/submit", request({ idempotencyKey: "k9", target: { type: "tool", name: "x" } }));
    expect(another._meta).toEqual({ [OWN]: { updates: 1, specVersion: SPEC_VERSION }, [EXT]: { updates: 1, specVersion: SPEC_VERSION } });

    // A client that still advertises only the old identifier counts as supporting the extension.
    const old = await session({ extensionId: OWN, extensionAliases: [EXT] }, { extensions: { [EXT]: {} } });
    expect(old.clientSupports()).toBe(true);
    expect((await old.client.listTools()).tools.map((t) => t.name)).not.toContain("change_requests_submit");
  });

  it("publishes changeRequest.updated with the status object to the owning principal", async () => {
    const events: any[] = [];
    const { call, service, client } = await session({ publishEvent: (e) => void events.push(e) });
    expect((client.getServerCapabilities() as any).extensions[EXT].events).toBe(true);
    const { requestId } = await call("changeRequests/submit", request());
    expect(events).toHaveLength(0);
    await service.transition(requestId, { status: "planned" });
    await call("changeRequests/withdraw", { requestId });
    expect(events.map((e) => [e.type, e.principal, e.payload.status])).toEqual([
      ["changeRequest.updated", "user_a", "planned"],
      ["changeRequest.updated", "user_a", "withdrawn"],
    ]);
  });

  it("keeps requests in a SQLite file that a later session reads", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "acr-")), "requests.db");
    const first = await session({ store: file });
    const { requestId } = await first.call("changeRequests/submit", request());
    await first.service.transition(requestId, { status: "shipped", resolution: shippedResolution });
    const second = await session({ store: file });
    const app = (await second.client.callTool({ name: "ping_app", arguments: {} })) as any;
    expect(app._meta).toEqual({ [EXT]: { updates: 1 } });
    const listed = await second.call("changeRequests/list");
    expect(listed.requests[0]).toMatchObject({ requestId, status: "shipped" });
  });

  it("answers changeRequests/scorecard with counts over every requester, for any caller", async () => {
    const a = await session();
    const { requestId } = await a.call("changeRequests/submit", request());
    await a.service.transition(requestId, { status: "shipped", resolution: shippedResolution });
    await expect(a.call("changeRequests/confirm", { requestId, outcome: "pass", evidence: "vibes" })).rejects.toMatchObject({ code: -32602 });
    const confirmed = await a.call("changeRequests/confirm", { requestId, outcome: "pass", evidence: "replay", testedVersion: "1.0.0" });
    expect(confirmed.confirmation).toMatchObject({ outcome: "pass", evidence: "replay", testedVersion: "1.0.0" });
    const b = await session({ service: a.service, getPrincipal: () => null });
    const card = await b.call("changeRequests/scorecard");
    expect(card).toMatchObject({
      requests: 1,
      principals: 1,
      shipped: 1,
      confirmations: {
        pass: 1,
        fail: 0,
        unconfirmed: 0,
        ineligible: 0,
        principals: 1,
        byEvidence: { replay: 1, observed: 0, judgment: 0, unspecified: 0 },
      },
    });
    expect(JSON.stringify(card)).not.toContain("user_a");
  });

  it("answers changeRequests/changes for any caller and puts the changes count in _meta and the notice", async () => {
    const { call, client, service } = await session();
    // Seeing the principal once sets where its unread count starts.
    await client.callTool({ name: "ping_app", arguments: {} });
    await service.publishChange({ version: "1.1.0", type: "added", summary: "ping_app takes a message." });
    await service.publishChange({ version: "1.1.0", type: "deprecated", summary: "ping is deprecated.", removeAfter: "2027-02-01" });

    const app = (await client.callTool({ name: "ping_app", arguments: {} })) as any;
    expect(app._meta).toEqual({ [EXT]: { changes: 1 } });
    expect(app.content.at(-1).text).toBe("Note from Demo: 1 change may affect your use of this server. Call whats_new to see them.");

    const feed = await call("changeRequests/changes", { sinceVersion: "1.0.0" });
    expect(feed.currentVersion).toBe("1.0.0"); // the McpServer's own version
    expect(feed.changes.map((c: any) => c.type)).toEqual(["deprecated", "added"]);
    expect(feed._meta).toEqual({ [EXT]: { specVersion: SPEC_VERSION } }); // reading the feed cleared the count
    await expect(call("changeRequests/changes", { sinceVersion: "1.0.0", since: "2026-01-01T00:00:00Z" })).rejects.toMatchObject({
      code: -32602,
      data: { reason: "invalid_params" },
    });

    const anon = await session({ getPrincipal: () => null });
    await anon.service.publishChange({ version: "1.1.0", type: "added", summary: "Public." });
    expect((await anon.call("changeRequests/changes")).changes).toHaveLength(1);
  });

  it("serves whats_new, which can turn the changes notice off", async () => {
    const { client, service } = await session();
    await client.callTool({ name: "ping_app", arguments: {} });
    await service.publishChange({ version: "2.0.0", type: "removed", summary: "ping is gone.", changed: [{ type: "tool", name: "ping" }] });
    const read = (await client.callTool({ name: "whats_new", arguments: { sinceVersion: "1.0.0", notify: false } })) as any;
    expect(read.content[0].text).toContain("- 2.0.0 removed (BREAKING) [ping]: ping is gone.");
    expect(read.structuredContent.changes).toHaveLength(1);
    await service.publishChange({ version: "2.1.0", type: "removed", summary: "pong is gone." });
    const app = (await client.callTool({ name: "ping_app", arguments: {} })) as any;
    expect(app._meta).toBeUndefined();
  });

  it("sends only the _meta counts when it registers no tools the lines could name", async () => {
    const { call, client, service } = await session({ legacyTools: false });
    const { requestId } = await call("changeRequests/submit", request());
    await service.transition(requestId, { status: "triaged" });
    const app = (await client.callTool({ name: "ping_app", arguments: {} })) as any;
    expect(app._meta).toEqual({ [EXT]: { updates: 1 } });
    expect(app.content).toEqual([{ type: "text", text: "pong" }]);
  });

  it("leaves the feed out when the store has none", async () => {
    const { client, call } = await session({ changes: false });
    expect((client.getServerCapabilities() as any).extensions[EXT].changes).toBe(false);
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain("whats_new");
    await expect(call("changeRequests/changes")).rejects.toMatchObject({ code: -32601 });
  });

  it("accepts anonymous callers with a ticket when turned on, and publishes no events for them", async () => {
    const events: any[] = [];
    const { call, client, service } = await session({ anonymous: true, getPrincipal: () => null, publishEvent: (e) => void events.push(e) });
    expect((client.getServerCapabilities() as any).extensions[EXT].anonymous).toBe(true);
    const filed = await call("changeRequests/submit", request());
    expect(filed.ticket).toMatch(/^crt_/);
    await service.transition(filed.requestId, { status: "shipped", resolution: shippedResolution });
    expect(await call("changeRequests/get", { requestId: filed.requestId, ticket: filed.ticket })).toMatchObject({ status: "shipped" });
    await expect(call("changeRequests/get", { requestId: filed.requestId, ticket: "crt_x" })).rejects.toMatchObject({
      data: { reason: "not_found" },
    });
    await expect(call("changeRequests/list")).rejects.toMatchObject({ data: { reason: "unauthenticated" } });
    expect(events).toEqual([]);

    // The legacy tools take the ticket too.
    const viaTool = (await client.callTool({ name: "change_requests_get", arguments: { requestId: filed.requestId, ticket: filed.ticket } })) as any;
    expect(viaTool.structuredContent.status).toBe("shipped");
  });

  it("still refuses anonymous callers by default", async () => {
    const { call, client } = await session({ getPrincipal: () => null });
    expect((client.getServerCapabilities() as any).extensions[EXT].anonymous).toBe(false);
    await expect(call("changeRequests/submit", request())).rejects.toMatchObject({ data: { reason: "unauthenticated" } });
  });
});

describe("retention terms warning", () => {
  const install = (options: Partial<ChangeRequestsOptions>) => {
    const warnings: string[] = [];
    installChangeRequests(new McpServer({ name: "app", version: "1.0.0" }), {
      appName: "App",
      extensionId: "com.example/change-requests",
      getPrincipal: () => "user_a",
      onWarning: (m) => void warnings.push(m),
      ...options,
    });
    return warnings;
  };

  it("warns once when a store keeps requests and no policyUri is set", () => {
    const file = join(mkdtempSync(join(tmpdir(), "acr-")), "requests.db");
    const warnings = install({ store: file });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("policyUri");
  });

  it("does not warn with a policyUri, or for a store that loses its requests", async () => {
    const { MemoryStore } = await import("../src/store.js");
    const file = join(mkdtempSync(join(tmpdir(), "acr-")), "requests.db");
    expect(install({ store: file, policyUri: "https://example.com/policy" })).toEqual([]);
    expect(install({})).toEqual([]);
    expect(install({ store: ":memory:" })).toEqual([]);
    expect(install({ store: new MemoryStore() })).toEqual([]);
  });

  it("counts a store that does not say as one that keeps requests", async () => {
    const { MemoryStore } = await import("../src/store.js");
    const custom = Object.assign(Object.create(MemoryStore.prototype) as InstanceType<typeof MemoryStore>, new MemoryStore());
    Object.defineProperty(custom, "persistent", { value: undefined });
    expect(install({ store: custom })).toHaveLength(1);
  });
});

describe("retention terms warning, other paths", () => {
  it("checks the store of a service the host passes, and treats in-memory SQLite URIs as keeping nothing", async () => {
    const { ChangeRequestService } = await import("../src/service.js");
    const { SqliteStore } = await import("../src/sqlite.js");
    const warnings: string[] = [];
    const base = { appName: "App", extensionId: "com.example/change-requests", getPrincipal: () => "user_a", onWarning: (m: string) => void warnings.push(m) };
    const file = join(mkdtempSync(join(tmpdir(), "acr-")), "requests.db");
    installChangeRequests(new McpServer({ name: "app", version: "1.0.0" }), { ...base, service: new ChangeRequestService({ store: SqliteStore.open(file) }) });
    expect(warnings).toHaveLength(1);
    installChangeRequests(new McpServer({ name: "app", version: "1.0.0" }), { ...base, store: "file::memory:?cache=shared" });
    installChangeRequests(new McpServer({ name: "app", version: "1.0.0" }), { ...base, store: "" });
    expect(warnings).toHaveLength(1);
  });
});

describe("retention terms warning, repeated installs", () => {
  it("warns once per store, ignores a blank policyUri, and survives a failing onWarning", async () => {
    const { ChangeRequestService } = await import("../src/service.js");
    const { SqliteStore } = await import("../src/sqlite.js");
    const file = join(mkdtempSync(join(tmpdir(), "acr-")), "requests.db");
    const service = new ChangeRequestService({ store: SqliteStore.open(file) });
    const warnings: string[] = [];
    const base = { appName: "App", extensionId: "com.example/change-requests", getPrincipal: () => "user_a", service };
    for (let i = 0; i < 3; i += 1) {
      installChangeRequests(new McpServer({ name: "app", version: "1.0.0" }), { ...base, policyUri: "  ", onWarning: (m) => void warnings.push(m) });
    }
    expect(warnings).toHaveLength(1);
    const other = new ChangeRequestService({ store: SqliteStore.open(join(mkdtempSync(join(tmpdir(), "acr-")), "b.db")) });
    expect(() =>
      installChangeRequests(new McpServer({ name: "app", version: "1.0.0" }), { ...base, service: other, onWarning: () => { throw new Error("boom"); } }),
    ).not.toThrow();
    const third = new ChangeRequestService({ store: SqliteStore.open(join(mkdtempSync(join(tmpdir(), "acr-")), "c.db")) });
    installChangeRequests(new McpServer({ name: "app", version: "1.0.0" }), { ...base, service: third, onWarning: async () => { throw new Error("later"); } });
    await new Promise((r) => setTimeout(r, 0));
  });
});

describe("status events", () => {
  it("publishes nothing for a shared credential, keeps publishing after a server closes, and keeps each publisher", async () => {
    const { ChangeRequestService } = await import("../src/service.js");
    const { MemoryStore } = await import("../src/store.js");
    const service = new ChangeRequestService({ store: new MemoryStore(), isSharedCredential: (p) => p === "team_key" });
    const events: { principal: string }[] = [];
    const server = new McpServer({ name: "app", version: "1.0.0" });
    installChangeRequests(server, { appName: "App", extensionId: "com.example/change-requests", getPrincipal: () => "user_a", service, publishEvent: (e) => void events.push(e) });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "agent", version: "1.0.0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const shared = await service.submit("team_key", request({ idempotencyKey: "team-6f1e2d3c4b5a69788796a5b4c3d2e1f0" }));
    await service.transition(shared.requestId, { status: "declined", message: "No." });
    const mine = await service.submit("user_a", request());
    await service.transition(mine.requestId, { status: "declined", message: "No." });
    await new Promise((r) => setTimeout(r, 0));
    expect(events.map((e) => e.principal)).toEqual(["user_a"]);
    // Closing the server does not stop events: a change made between requests still goes out.
    await client.close();
    await server.close();
    const later = await service.submit("user_a", request());
    await service.transition(later.requestId, { status: "declined", message: "No." });
    await new Promise((r) => setTimeout(r, 0));
    expect(events).toHaveLength(2);
    // Another publisher gets its own events, and the first keeps getting them.
    const other: unknown[] = [];
    installChangeRequests(new McpServer({ name: "app", version: "1.0.0" }), { appName: "App", extensionId: "com.example/change-requests", getPrincipal: () => "user_a", service, publishEvent: (e) => void other.push(e) });
    const last = await service.submit("user_a", request());
    await service.transition(last.requestId, { status: "declined", message: "No." });
    await new Promise((r) => setTimeout(r, 0));
    expect([events.length, other.length]).toEqual([3, 1]);
  });
});

describe("status events through a wrapped service", () => {
  it("subscribes through the wrapper, so its own rules apply", async () => {
    const { ChangeRequestService } = await import("../src/service.js");
    const { MemoryStore } = await import("../src/store.js");
    const inner = new ChangeRequestService({ store: new MemoryStore() });
    const wrapped = new Proxy(inner, {
      get(target, prop) {
        if (prop === "statusOf") return async (id: string) => ({ ...(await target.statusOf(id)), title: "[redacted]" });
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const events: { payload: { title?: string } }[] = [];
    installChangeRequests(new McpServer({ name: "app", version: "1.0.0" }), { appName: "App", extensionId: "com.example/change-requests", getPrincipal: () => "user_a", service: wrapped, publishEvent: (e) => void events.push(e as never) });
    const filed = await inner.submit("user_a", request());
    await inner.transition(filed.requestId, { status: "declined", message: "No." });
    await new Promise((r) => setTimeout(r, 0));
    expect(events.map((e) => e.payload.title)).toEqual(["[redacted]"]);
  });
});

describe("specVersion option", () => {
  it("leaves the field out, and never fails the call, when the function throws", async () => {
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
    const { installChangeRequests } = await import("../src/middleware.js");
    const { MemoryStore } = await import("../src/store.js");
    const server = new McpServer({ name: "t", version: "1.0.0" });
    const installed = installChangeRequests(server, {
      appName: "T",
      extensionId: "com.example/change-requests",
      getPrincipal: () => null,
      store: new MemoryStore(),
      onWarning: () => undefined,
      specVersion: () => {
        throw new Error("lookup failed");
      },
    });
    expect(installed.settings.specVersion).toBeUndefined();
  });
});
