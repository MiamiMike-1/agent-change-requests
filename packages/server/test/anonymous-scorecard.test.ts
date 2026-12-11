import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { describe, expect, it, vi } from "vitest";
import { anonymousScorecard } from "../src/fetch.js";
import { installChangeRequests } from "../src/middleware.js";
import { ChangeRequestService } from "../src/service.js";
import { MemoryStore } from "../src/store.js";

const EXT = "com.example/change-requests";
const URL_ = "https://app.example.com/mcp";
const HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const CALL = { jsonrpc: "2.0", id: 7, method: "changeRequests/scorecard", params: {} };

const req = (body: unknown, headers: Record<string, string> = {}, method = "POST") =>
  new Request(URL_, { method, headers: { ...HEADERS, ...headers }, ...(method === "POST" ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}) });

async function withRequests(n = 2) {
  const service = new ChangeRequestService({ store: new MemoryStore(), anonymous: true });
  for (let i = 0; i < n; i++) {
    await service.submit(`user-${i}`, { kind: "friction", title: `t${i}`, description: "d", idempotencyKey: `k${i}` } as never);
  }
  return service;
}

/** The host's own signed-in route, for comparing answers. */
async function signedInRoute(service: ChangeRequestService, request: Request, principal: string | null) {
  const server = new McpServer({ name: "Example MCP", version: "1.0.0" });
  installChangeRequests(server, { appName: "Example MCP", extensionId: EXT, service, getPrincipal: () => principal, legacyTools: false });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(request);
}

describe("anonymousScorecard", () => {
  it("answers the scorecard with no credential, the same as the host's own route", async () => {
    const service = await withRequests();
    const scorecard = anonymousScorecard({ service, appName: "Example MCP", extensionId: EXT, cacheMs: 0 });
    const res = await scorecard(req(CALL));
    expect(res?.status).toBe(200);
    const body = (await res!.json()) as { id: number; result: Record<string, unknown> };
    expect(body.id).toBe(7);
    expect(body.result).toMatchObject({ requests: 2, principals: 2 });
    expect((body.result._meta as Record<string, { specVersion: string }>)[EXT]!.specVersion).toBeTypeOf("string");

    const own = (await (await signedInRoute(service, req(CALL), null)).json()) as { result: Record<string, unknown> };
    expect({ ...body.result, asOf: undefined }).toEqual({ ...own.result, asOf: undefined });
  });

  it("puts _meta under every advertised identifier", async () => {
    const service = await withRequests(1);
    const old = "com.example-old/change-requests";
    const scorecard = anonymousScorecard({ service, appName: "Example MCP", extensionId: EXT, extensionAliases: [old] });
    const body = (await (await scorecard(req(CALL)))!.json()) as { result: { _meta: Record<string, unknown> } };
    expect(Object.keys(body.result._meta).sort()).toEqual([EXT, old].sort());
  });

  it("returns null for anything else and leaves the body for the host", async () => {
    const service = await withRequests(1);
    const scorecard = anonymousScorecard({ service, appName: "Example MCP", extensionId: EXT });
    const cases: Request[] = [
      req({ ...CALL, method: "tools/list" }),
      req({ jsonrpc: "2.0", method: "changeRequests/scorecard" }), // a notification
      req([CALL]), // a batch
      req("not json"),
      req(null, {}, "GET"),
      req(CALL, { authorization: "Bearer abc" }),
      req(CALL, { "content-type": "text/plain" }),
      req({ ...CALL, jsonrpc: "1.0" }),
      req({ ...CALL, id: 1.5 }),
      req({ ...CALL, result: {} }),
      req({ ...CALL, params: [] }),
      req(CALL, { "content-type": "application/json; charset=utf-8, text/plain" }),
    ];
    for (const r of cases) {
      expect(await scorecard(r)).toBeNull();
      if (r.method === "POST") expect(await r.text()).not.toBe("");
    }
  });

  it("answers a signed-in request too when includeSignedIn is set", async () => {
    const service = await withRequests(1);
    const scorecard = anonymousScorecard({ service, appName: "Example MCP", extensionId: EXT, includeSignedIn: true });
    const res = await scorecard(req(CALL, { authorization: "Bearer abc" }));
    expect(res?.status).toBe(200);
  });

  it("passes on a body over the cap, declared or not", async () => {
    const service = await withRequests(1);
    const scorecard = anonymousScorecard({ service, appName: "Example MCP", extensionId: EXT, maxBodyBytes: 64 });
    const padded = { ...CALL, params: { pad: "x".repeat(200) } };
    expect(await scorecard(req(padded))).toBeNull();
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(JSON.stringify(padded)));
        c.close();
      },
    });
    const undeclared = new Request(URL_, { method: "POST", headers: HEADERS, body: stream, duplex: "half" } as RequestInit);
    expect(await scorecard(undeclared)).toBeNull();
    expect((await undeclared.text()).length).toBeGreaterThan(64);
  });

  it("checks headers and params the way the SDK transport does", async () => {
    const service = await withRequests(1);
    const scorecard = anonymousScorecard({ service, appName: "Example MCP", extensionId: EXT });
    expect((await scorecard(req(CALL, { "mcp-protocol-version": "1999-01-01" })))?.status).toBe(400);
    expect((await scorecard(req(CALL, { accept: "text/html" })))?.status).toBe(406);
    // Not a JSON-RPC request at all: the host decides.
    expect(await scorecard(req({ ...CALL, params: "x" }))).toBeNull();
  });

  it("reuses one answer for cacheMs, then computes it again", async () => {
    const service = await withRequests(1);
    let t = 1_000_000;
    const spy = vi.spyOn(service, "serverScorecard");
    const scorecard = anonymousScorecard({ service, appName: "Example MCP", extensionId: EXT, cacheMs: 1000, now: () => t });
    await scorecard(req(CALL));
    await scorecard(req(CALL));
    expect(spy).toHaveBeenCalledTimes(1);
    t += 1000;
    await scorecard(req(CALL));
    expect(spy).toHaveBeenCalledTimes(2);
    // A clock that steps back does not keep the old answer forever.
    t -= 10_000_000;
    await scorecard(req(CALL));
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it("does not keep a failed read, and never sends its reason", async () => {
    const service = await withRequests(1);
    const spy = vi.spyOn(service, "serverScorecard").mockRejectedValueOnce(new Error("store down"));
    const seen: unknown[] = [];
    const scorecard = anonymousScorecard({ service, appName: "Example MCP", extensionId: EXT, onError: (e) => seen.push(e) });
    const failed = (await (await scorecard(req(CALL)))!.json()) as { error?: { message: string } };
    expect(failed.error?.message).not.toContain("store down");
    const ok = (await (await scorecard(req(CALL)))!.json()) as { result?: { requests: number } };
    expect(ok.result?.requests).toBe(1);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(String(seen[0])).toContain("store down");
  });

  it("reads the store once per call with cacheMs 0, and answers when notice counts fail", async () => {
    const service = await withRequests(1);
    const spy = vi.spyOn(service, "serverScorecard");
    vi.spyOn(service, "notices").mockRejectedValue(new Error("feed down"));
    const scorecard = anonymousScorecard({ service, appName: "Example MCP", extensionId: EXT, cacheMs: 0 });
    const ok = (await (await scorecard(req(CALL)))!.json()) as { result?: { requests: number } };
    expect(ok.result?.requests).toBe(1);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("passes on a body that cannot be read", async () => {
    const service = await withRequests(1);
    const scorecard = anonymousScorecard({ service, appName: "Example MCP", extensionId: EXT });
    const stream = new ReadableStream({
      start(c) {
        c.error(new Error("client went away"));
      },
    });
    const broken = new Request(URL_, { method: "POST", headers: HEADERS, body: stream, duplex: "half" } as RequestInit);
    expect(await scorecard(broken)).toBeNull();
  });

  it("never looks at who the caller is", async () => {
    const service = await withRequests(1);
    const notices = vi.spyOn(service, "notices");
    const scorecard = anonymousScorecard({ service, appName: "Example MCP", extensionId: EXT, includeSignedIn: true });
    await scorecard(req(CALL, { authorization: "Bearer abc" }));
    expect(notices.mock.calls.every(([p]) => p === null)).toBe(true);
  });

  it("gives the fixed message when the host's clock throws", async () => {
    const service = await withRequests(1);
    const seen: unknown[] = [];
    const scorecard = anonymousScorecard({
      service,
      appName: "Example MCP",
      extensionId: EXT,
      now: () => {
        throw new Error("secret-clock-detail");
      },
      onError: (e) => seen.push(e),
    });
    const text = await (await scorecard(req(CALL)))!.text();
    expect(text).not.toContain("secret-clock-detail");
    expect(text).toContain("not available");
    expect(String(seen[0])).toContain("secret-clock-detail");
  });

  it("contains an async onError that rejects", async () => {
    const service = await withRequests(1);
    vi.spyOn(service, "serverScorecard").mockRejectedValueOnce(new Error("store down"));
    const unhandled: unknown[] = [];
    const listener = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", listener);
    try {
      const scorecard = anonymousScorecard({ service, appName: "Example MCP", extensionId: EXT, onError: async () => Promise.reject(new Error("logger down")) });
      await scorecard(req(CALL));
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });

  it("shares one read in flight, even past cacheMs, and dates the cache from when it finished", async () => {
    const service = await withRequests(1);
    let t = 1_000;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const real = service.serverScorecard.bind(service);
    const spy = vi.spyOn(service, "serverScorecard").mockImplementation(async () => {
      await gate;
      return real();
    });
    const scorecard = anonymousScorecard({ service, appName: "Example MCP", extensionId: EXT, cacheMs: 100, now: () => t });
    const first = scorecard(req(CALL));
    await new Promise((r) => setTimeout(r, 10));
    t += 500;
    const second = scorecard(req(CALL));
    await new Promise((r) => setTimeout(r, 10));
    release();
    expect((await first)?.status).toBe(200);
    expect((await second)?.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    t += 50;
    await scorecard(req(CALL));
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("applies the host's Origin allowlist", async () => {
    const service = await withRequests(1);
    const scorecard = anonymousScorecard({
      service,
      appName: "Example MCP",
      extensionId: EXT,
      enableDnsRebindingProtection: true,
      allowedOrigins: ["https://app.example.com"],
    });
    expect((await scorecard(req(CALL, { origin: "https://evil.example.net" })))?.status).toBe(403);
    expect((await scorecard(req(CALL, { origin: "https://app.example.com" })))?.status).toBe(200);
  });

  it("works with a service subclass that uses #private fields", async () => {
    class Guarded extends ChangeRequestService {
      #feed = false;
      override get changesEnabled(): boolean {
        return this.#feed;
      }
    }
    const service = new Guarded({ store: new MemoryStore() });
    const scorecard = anonymousScorecard({ service, appName: "Example MCP", extensionId: EXT });
    expect((await scorecard(req(CALL)))?.status).toBe(200);
  });

  it("applies allowedHosts, and an allowlist alone turns protection on", async () => {
    const service = await withRequests(1);
    const scorecard = anonymousScorecard({ service, appName: "Example MCP", extensionId: EXT, allowedHosts: ["app.example.com"] });
    expect((await scorecard(req(CALL, { host: "evil.example.net" })))?.status).toBe(403);
    expect((await scorecard(req(CALL, { host: "app.example.com" })))?.status).toBe(200);
  });

  it("starts a new read when one is stuck", async () => {
    const service = await withRequests(1);
    let t = 1_000;
    const real = service.serverScorecard.bind(service);
    const spy = vi
      .spyOn(service, "serverScorecard")
      .mockImplementationOnce(() => new Promise(() => undefined))
      .mockImplementation(() => real());
    const scorecard = anonymousScorecard({ service, appName: "Example MCP", extensionId: EXT, cacheMs: 1000, now: () => t });
    void scorecard(req(CALL));
    await new Promise((r) => setTimeout(r, 10));
    t += 30_000;
    expect((await scorecard(req(CALL)))?.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(2);
  });
});
