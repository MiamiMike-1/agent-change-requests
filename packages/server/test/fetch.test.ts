import { describe, expect, it } from "vitest";
import { endpointCaller } from "../src/endpoint.js";
import { changeRequestsFetchHandler, rateLimiter } from "../src/fetch.js";
import { MemoryStore } from "../src/store.js";
import { shippedResolution } from "./helpers.js";
import { ChangeRequestsEndpointSink } from "../src/upstream.js";

const EXT = "com.example/change-requests";

function endpoint(extra: Record<string, unknown> = {}) {
  return changeRequestsFetchHandler({
    appName: "Maintainers",
    extensionId: EXT,
    getPrincipal: () => null,
    anonymous: true,
    legacyTools: false,
    store: new MemoryStore(),
    ...extra,
  });
}

const post = (handler: (r: Request) => Promise<Response>, body: unknown, headers: Record<string, string> = {}) =>
  handler(
    new Request("https://maintainers.example.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

describe("changeRequestsFetchHandler", () => {
  it("answers a stateless anonymous submit and a get by ticket", async () => {
    const { handler, service } = endpoint();
    const submit = await post(handler, {
      jsonrpc: "2.0",
      id: 1,
      method: "changeRequests/submit",
      params: { kind: "friction", title: "t", description: "d", idempotencyKey: "k1-6f1e2d3c4b5a69788796a5b4c3d2e1f0", target: { type: "extension", name: EXT } },
    });
    expect(submit.status).toBe(200);
    const { result } = (await submit.json()) as { result: { requestId: string; ticket: string } };
    expect(result.ticket).toBeTypeOf("string");

    await service.transition(result.requestId, { status: "declined", message: "Not now." });
    const got = await post(handler, {
      jsonrpc: "2.0",
      id: 2,
      method: "changeRequests/get",
      params: { requestId: result.requestId, ticket: result.ticket },
    });
    expect(((await got.json()) as { result: { status: string } }).result.status).toBe("declined");
  });

  it("keeps a markSeen: false read quiet for a signed-in caller, leaving the reminder for a later read", async () => {
    const { handler, service } = endpoint({ getPrincipal: () => "user_a", anonymous: false });
    const submit = await post(handler, {
      jsonrpc: "2.0",
      id: 1,
      method: "changeRequests/submit",
      params: { kind: "friction", title: "t", description: "d", idempotencyKey: "quiet-1", target: { type: "extension", name: EXT } },
    });
    const { result } = (await submit.json()) as { result: { requestId: string } };
    await service.transition(result.requestId, {
      status: "shipped",
      resolution: shippedResolution,
      version: "1.2.0",
    });
    // The update is collected without a notice, so the reminder to confirm is due next.
    await service.list("user_a");
    type Meta = { result: { _meta: Record<string, Record<string, unknown>> } };
    const peek = (await (
      await post(handler, { jsonrpc: "2.0", id: 2, method: "changeRequests/list", params: { markSeen: false } })
    ).json()) as Meta;
    expect(peek.result._meta[EXT]?.unconfirmed).toBeUndefined();
    const read = (await (
      await post(handler, { jsonrpc: "2.0", id: 3, method: "changeRequests/list", params: {} })
    ).json()) as Meta;
    expect(read.result._meta[EXT]?.unconfirmed).toBe(1);
  });

  it("answers server/discover with no initialize first, on a protocol version it speaks", async () => {
    const { handler } = endpoint();
    const discover = { jsonrpc: "2.0", id: 1, method: "server/discover", params: {} };
    const found = await post(handler, discover, { "mcp-protocol-version": "2025-11-25" });
    expect(found.status).toBe(200);
    const { result } = (await found.json()) as { result: { capabilities: { extensions: Record<string, { anonymous: boolean }> } } };
    expect(result.capabilities.extensions[EXT]).toMatchObject({ anonymous: true });
    // A client on a newer protocol is turned away by the SDK's transport before the handler
    // runs, and falls back to initialize.
    expect((await post(handler, discover, { "mcp-protocol-version": "2026-07-28" })).status).toBe(400);
  });

  it("works with the relay's endpoint sink through a full MCP client", async () => {
    const { handler, service } = endpoint();
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init))) as typeof fetch;
    try {
      const sink = new ChangeRequestsEndpointSink({ call: endpointCaller("https://maintainers.example.com/mcp", { extensionId: EXT }) });
      const sent = await sink.forward({ requestId: "crq_1", kind: "bug", title: "t", description: "d", submittedAt: "2026-01-01T00:00:00Z" });
      expect(await sink.poll(sent.ref)).toEqual({ state: "open" });
      expect((await service.listAll()).items).toHaveLength(1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("leaves the submit tool out of tools/list when that request says the client has the extension", async () => {
    const { handler } = endpoint({ legacyTools: true });
    const names = async (params: Record<string, unknown>) => {
      const res = await post(handler, { jsonrpc: "2.0", id: 1, method: "tools/list", params });
      return ((await res.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    };
    // A stateless server never sees initialize, so the request's own _meta is all it has.
    expect(await names({})).toContain("change_requests_submit");
    const withExtension = await names({ _meta: { "io.modelcontextprotocol/clientCapabilities": { extensions: { [EXT]: {} } } } });
    expect(withExtension).not.toContain("change_requests_submit");
    expect(withExtension).toContain("change_requests_get");
  });

  it("answers a stored submit even when the notice counts cannot be read", async () => {
    const { handler, service } = endpoint();
    service.notices = async () => {
      throw new Error("store timed out");
    };
    const submit = await post(handler, {
      jsonrpc: "2.0",
      id: 1,
      method: "changeRequests/submit",
      params: { kind: "friction", title: "t", description: "d", idempotencyKey: "k9-6f1e2d3c4b5a69788796a5b4c3d2e1f0", target: { type: "extension", name: EXT } },
    });
    const body = (await submit.json()) as { result?: { requestId: string; _meta: Record<string, { specVersion: string }> }; error?: unknown };
    expect(body.error).toBeUndefined();
    expect(body.result!.requestId).toBeTypeOf("string");
    expect(body.result!._meta[EXT]!.specVersion).toBeTypeOf("string");
    expect((await service.listAll()).items).toHaveLength(1);
  });

  it("answers GET and DELETE with 405, without opening a stream or counting the call", async () => {
    let checked = 0;
    const { handler } = endpoint({ allow: () => ((checked += 1), true) });
    for (const method of ["GET", "DELETE"]) {
      const response = await handler(
        new Request("https://maintainers.example.com/mcp", { method, headers: { accept: "text/event-stream" } }),
      );
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
      expect((await response.json()).error.message).toBe("Method not allowed.");
    }
    expect(checked).toBe(0);
  });

  it("stops reading a body with no Content-Length once it passes the limit", async () => {
    const { handler } = endpoint({ maxBodyBytes: 200 });
    let pulled = 0;
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(100).fill(120));
      },
      cancel() {
        cancelled = true;
      },
    });
    const request = new Request("https://maintainers.example.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: endless,
      duplex: "half",
    } as RequestInit);
    expect(request.headers.get("content-length")).toBeNull();
    expect((await handler(request)).status).toBe(413);
    expect(pulled).toBeLessThan(10);
    expect(cancelled).toBe(true);
  });

  it("refuses oversized bodies and callers over the limit", async () => {
    const { handler } = endpoint({ maxBodyBytes: 200, allow: rateLimiter({ limit: 2, now: () => 0 }) });
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    const from = { "x-forwarded-for": "203.0.113.5" };
    expect((await post(handler, "x".repeat(500), from)).status).toBe(413);
    expect((await post(handler, ping, from)).status).toBe(200);
    expect((await post(handler, ping, from)).status).toBe(429);
    expect((await post(handler, ping, { "x-forwarded-for": "203.0.113.9" })).status).toBe(200);
  });
});

describe("status events through the fetch handler", () => {
  it("publishes one event per change however many requests the handler served", async () => {
    const events: unknown[] = [];
    const { handler, service } = endpoint({ anonymous: false, getPrincipal: () => "user_a", publishEvent: (e: unknown) => void events.push(e) });
    // A change before the first request is published too.
    const early = await service.submit("user_a", { kind: "friction", title: "t", description: "d", idempotencyKey: "k-early", target: { type: "extension", name: EXT } });
    await service.transition(early.requestId, { status: "declined", message: "Not now." });
    await new Promise((r) => setTimeout(r, 0));
    expect(events).toHaveLength(1);
    events.length = 0;
    for (let id = 1; id <= 3; id += 1) await post(handler, { jsonrpc: "2.0", id, method: "server/discover", params: {} }, { "mcp-protocol-version": "2025-11-25" });
    const filed = await service.submit("user_a", { kind: "friction", title: "t", description: "d", idempotencyKey: "k-events", target: { type: "extension", name: EXT } });
    await service.transition(filed.requestId, { status: "declined", message: "Not now." });
    await new Promise((r) => setTimeout(r, 0));
    expect(events).toHaveLength(1);
  });
});
