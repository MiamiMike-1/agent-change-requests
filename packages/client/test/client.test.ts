import { installChangeRequests, type StatusEvent } from "@agent-change-requests/server/middleware";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ChangeRequestsClient, changeRequestsCapabilities, MemoryLedger, type ChangeRequestsClientOptions } from "../src/index.js";

const EXT = "com.example/change-requests";

const invoices = [
  { id: "inv_1", customer_id: "cus_1", amount: 100 },
  { id: "inv_2", customer_id: "cus_2", amount: 250 },
];

async function setup(options: Partial<ChangeRequestsClientOptions> = {}, principal: string | null = "user_a") {
  const state = { fixed: false };
  const events: StatusEvent[] = [];
  const server = new McpServer({ name: "invoices", version: "1.0.0" });
  const { service } = installChangeRequests(server, {
    appName: "Invoices",
    extensionId: EXT,
    store: ":memory:",
    getPrincipal: () => principal,
    publishEvent: (e) => {
      events.push(e);
    },
  });
  server.registerTool(
    "list_invoices",
    {
      description: "List invoices.",
      inputSchema: { customer_id: z.string().optional() },
      annotations: { readOnlyHint: true },
      outputSchema: { invoices: z.array(z.object({ id: z.string(), customer_id: z.string(), amount: z.number() })) },
    },
    async ({ customer_id }) => {
      const rows = state.fixed && customer_id ? invoices.filter((i) => i.customer_id === customer_id) : invoices;
      return { content: [{ type: "text" as const, text: JSON.stringify(rows) }], structuredContent: { invoices: rows } };
    },
  );

  const consent = { consent: options.consent ?? true, ephemeral: options.ephemeral ?? false };
  const client = new Client({ name: "agent", version: "1.0.0" }, { capabilities: changeRequestsCapabilities(EXT, consent) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const shipped: string[] = [];
  const cr = new ChangeRequestsClient(client, {
    extensionId: EXT,
    serverName: "Invoices",
    ledger: new MemoryLedger(),
    onShipped: (s) => {
      shipped.push(s.requestId);
    },
    ...options,
    ...consent,
  });
  return { state, events, service, client, cr, shipped };
}

const test = {
  description: "Filter by customer returns only that customer's invoices",
  call: { method: "tools/call" as const, params: { name: "list_invoices", arguments: { customer_id: "cus_1" } } },
  expect: {
    isError: false,
    structuredContentSchema: {
      type: "object",
      properties: { invoices: { type: "array", items: { properties: { customer_id: { const: "cus_1" } } } } },
      required: ["invoices"],
    },
  },
};

const gap = {
  kind: "missing_capability" as const,
  title: "list_invoices cannot filter by customer",
  description: "Fetching one customer's invoices means paging through all of them. Reported by jane@example.com.",
  target: { type: "tool" as const, name: "list_invoices" },
  context: { goal: "Total one customer's invoices", workaround: "List all invoices and filter client-side" },
  acceptanceTests: [test],
};

describe("advertising", () => {
  it("advertises only with consent and never from an ephemeral session", () => {
    expect(changeRequestsCapabilities(EXT, { consent: true })).toEqual({ extensions: { [EXT]: {} } });
    expect(changeRequestsCapabilities(EXT, { consent: false })).toEqual({});
    expect(changeRequestsCapabilities(EXT, { consent: true, ephemeral: true })).toEqual({});
    // A base reused from a session with consent loses this extension, and only this one.
    const base = { extensions: { [EXT]: {}, "com.example/other": {} } } as never;
    expect(changeRequestsCapabilities(EXT, { consent: false }, base)).toEqual({ extensions: { "com.example/other": {} } });
    expect(changeRequestsCapabilities(EXT, { consent: false }, { extensions: { [EXT]: {} } } as never)).toEqual({});
    expect(changeRequestsCapabilities(EXT, { consent: false }, { extensions: { [EXT]: {}, "com.example/old-name": {} } } as never, ["com.example/old-name"])).toEqual({});
  });

  it("lets the model name an extension target in the submission tool", async () => {
    const { cr } = await setup();
    const target = (cr.submissionTool().inputSchema as { properties: { target: { properties: { type: { enum: string[] }; component?: unknown } } } }).properties.target;
    expect(target.properties.type.enum).toContain("extension");
    expect(target.properties.component).toBeDefined();
  });

  it("reads the server's settings and hides the legacy submit tool from an extension client", async () => {
    const { cr, client } = await setup();
    expect(cr.settings()).toMatchObject({ kinds: ["bug", "friction", "missing_capability", "feature_request"], acceptanceTests: true, events: true, anonymous: false });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain("change_requests_submit");
    expect(names).toContain("change_requests_list");

    const plain = await setup({ consent: false });
    const plainNames = (await plain.client.listTools()).tools.map((t) => t.name);
    expect(plainNames).toContain("change_requests_submit");
  });

  it("gives the model one submission tool, with tests only when the server takes them", async () => {
    const { cr } = await setup();
    const tool = cr.submissionTool();
    expect(tool.name).toBe("file_change_request");
    expect(tool.description).toContain("Invoices");
    expect(Object.keys((tool.inputSchema as { properties: object }).properties)).toContain("acceptanceTests");
    expect(Object.keys((tool.inputSchema as { properties: object }).properties)).not.toContain("idempotencyKey");
  });
});

describe("the loop, end to end", () => {
  it("files a redacted request, learns it shipped, re-runs its test, and confirms", async () => {
    const { cr, client, service, state, events, shipped } = await setup({ trustReadOnlyHints: true });

    const filed = await cr.submit(gap);
    expect(filed.submitted).toBe(true);
    if (!filed.submitted) return;
    expect(filed.findings).toEqual([{ path: "description", rule: "email" }]);
    const requestId = filed.result.requestId;
    const stored = (await service.listAll()).items[0]!;
    expect(stored.description).toContain("<email>");
    expect(stored.description).not.toContain("jane@example.com");
    expect(stored.acceptanceTests).toHaveLength(1);

    // An exact retry is not filed twice.
    expect(await cr.submit({ ...gap })).toMatchObject({ submitted: false, reason: "already_filed", requestId });
    // Another request about the same tool is pointed out, not silently dropped.
    const other = { ...gap, title: "list_invoices pages are out of order", description: "Page 2 repeats rows from page 1." };
    expect(await cr.submit(other)).toEqual({
      submitted: false,
      reason: "possible_duplicate",
      matches: [{ requestId, title: gap.title, status: "received" }],
    });
    // The change ships.
    state.fixed = true;
    await service.transition(requestId, { status: "shipped", version: "1.1.0", resolution: { availability: "all", workaroundObsolete: true } });
    expect(events.at(-1)).toMatchObject({ type: "changeRequest.updated", principal: "user_a", requestId, payload: { status: "shipped" } });

    // Any tool result carries the notice; inspecting it reads the inbox.
    const result = (await client.callTool({ name: "list_invoices", arguments: {} })) as { content: unknown[]; _meta?: Record<string, unknown> };
    expect(result._meta?.[EXT]).toEqual({ updates: 1 });
    const seen = await cr.inspect(result);
    expect(seen.updates).toBe(1);
    expect(seen.inbox?.shipped.map((s) => s.requestId)).toEqual([requestId]);
    expect(shipped).toEqual([requestId]);
    expect(cr.entries()[0]).toMatchObject({ requestId, status: "shipped", workaroundObsolete: true });

    // The update notice is gone once read. The reminder to confirm went out on the inbox
    // read itself and comes back at most once a day, so this result carries nothing.
    const after = (await client.callTool({ name: "list_invoices", arguments: {} })) as { _meta?: Record<string, unknown> };
    expect(after._meta?.[EXT]).toBeUndefined();

    const confirmed = await cr.retestAndConfirm(requestId);
    const done = (await client.callTool({ name: "list_invoices", arguments: {} })) as { _meta?: Record<string, unknown> };
    expect(done._meta?.[EXT]).toBeUndefined();
    expect(confirmed.outcome).toBe("pass");
    expect(confirmed.status?.confirmation).toMatchObject({ outcome: "pass", evidence: "replay", testedVersion: "1.0.0" });
    expect(cr.entries()[0]).toMatchObject({ confirmed: "pass" });

    // The server's scorecard now shows one shipped request confirmed fixed.
    const card = await cr.scorecard();
    expect(card).toMatchObject({ requests: 1, shipped: 1, confirmations: { pass: 1, unconfirmed: 0 } });
    expect(card).not.toHaveProperty("_meta");
  });

  it("confirms fail when the shipped change does not do what the test asked", async () => {
    const { cr, service } = await setup({ trustReadOnlyHints: true });
    const filed = await cr.submit(gap);
    if (!filed.submitted) throw new Error("not submitted");
    await service.transition(filed.result.requestId, { status: "shipped", resolution: { availability: "all" } });
    const confirmed = await cr.retestAndConfirm(filed.result.requestId);
    expect(confirmed.outcome).toBe("fail");
    const record = (await service.listAll()).items[0]!;
    expect(record.confirmations.at(-1)).toMatchObject({ outcome: "fail", tests: [{ index: 0, outcome: "fail" }] });
    expect(record.confirmations.at(-1)?.note).toContain("schema");
  });
});

describe("safe replay (SEP section 11)", () => {
  async function shippedRequest(options: Parameters<typeof setup>[0] = {}) {
    const ctx = await setup(options);
    const filed = await ctx.cr.submit(gap);
    if (!filed.submitted) throw new Error("not submitted");
    ctx.state.fixed = true;
    await ctx.service.transition(filed.result.requestId, { status: "shipped", resolution: { availability: "all" } });
    return { ...ctx, requestId: filed.result.requestId };
  }

  // The field-test incident: session A files and disappears, session B (an unrelated
  // checker) reads the inbox and writes nothing, and session C starts with an empty ledger
  // and no hint, finds the pending request, and checks it.
  for (const fixed of [true, false]) {
    it(`survives the lost requester and the cleared notice, reporting ${fixed ? "pass with the fix" : "fail without it"}`, async () => {
      const ctx = await setup();
      const filed = await ctx.cr.submit(gap); // session A
      if (!filed.submitted) throw new Error("not submitted");
      ctx.state.fixed = fixed;
      await ctx.service.transition(filed.result.requestId, { status: "shipped", resolution: { availability: "all", workaroundObsolete: true } });
      const session = (options: Partial<ChangeRequestsClientOptions> = {}) =>
        new ChangeRequestsClient(ctx.client, { extensionId: EXT, serverName: "Invoices", ledger: new MemoryLedger(), consent: true, ephemeral: false, ...options });

      const checker = session(); // session B: reads the inbox, clearing the update, and moves on
      await checker.list({});
      expect((await ctx.service.notices("user_a")).updates).toBe(0);
      expect((await ctx.service.listAll()).items[0]!.confirmations).toEqual([]);

      const verifier = session({ trustReadOnlyHints: true }); // session C
      const digest = await verifier.verificationDigest();
      expect(digest).toMatchObject({ pending: 1, workaroundsToRetire: 1, requestIds: [filed.result.requestId] });
      expect(await verifier.confirmShipped()).toEqual([{ requestId: filed.result.requestId, outcome: fixed ? "pass" : "fail" }]);
      expect((await ctx.service.listAll()).items[0]!.confirmations.at(-1)).toMatchObject({
        outcome: fixed ? "pass" : "fail",
        evidence: "replay",
        initiatedBy: "schedule",
      });
      expect(await verifier.verificationDigest()).toBeNull();
    });

    it(`dismisses the reminder over the protocol and leaves verification pending (${fixed ? "fixed" : "broken"})`, async () => {
      const ctx = await setup();
      const filed = await ctx.cr.submit(gap);
      if (!filed.submitted) throw new Error("not submitted");
      await ctx.service.transition(filed.result.requestId, { status: "shipped", resolution: { availability: "all" } });
      await ctx.cr.dismissConfirmReminder();
      expect(await ctx.service.pendingConfirmations("user_a")).toBe(0);
      expect(await ctx.cr.pendingVerification()).toHaveLength(1);
    });

    if (fixed) {
      it("keeps a shared inbox to the host's own project when asked", async () => {
        const ctx = await setup();
        const filed = await ctx.cr.submit(gap);
        if (!filed.submitted) throw new Error("not submitted");
        await ctx.service.transition(filed.result.requestId, { status: "shipped", resolution: { availability: "all" } });
        const own = new Set<string>();
        expect(await ctx.cr.verificationDigest({ belongsToProject: (id) => own.has(id) })).toBeNull();
        own.add(filed.result.requestId);
        expect(await ctx.cr.verificationDigest({ belongsToProject: (id) => own.has(id) })).toMatchObject({ pending: 1 });
      });
    }
  }

  it("lets a later session with an empty ledger check every shipped request, using the tests the server returns", async () => {
    const { client, service, requestId } = await shippedRequest();
    const later = new ChangeRequestsClient(client, {
      extensionId: EXT,
      serverName: "Invoices",
      ledger: new MemoryLedger(),
      consent: true,
      ephemeral: false,
      trustReadOnlyHints: true,
    });
    expect(await later.confirmShipped()).toEqual([{ requestId, outcome: "pass" }]);
    expect((await service.listAll()).items[0]!.confirmations.at(-1)).toMatchObject({ outcome: "pass", evidence: "replay" });
    // Nothing is left waiting, so a second run does nothing.
    expect(await later.confirmShipped()).toEqual([]);
  });

  it("confirms from a later session whose ledger cannot be read at all", async () => {
    const { client, service, requestId } = await shippedRequest();
    const broken = new MemoryLedger();
    broken.load = () => {
      throw new Error("disk gone");
    };
    const errors: Error[] = [];
    const later = new ChangeRequestsClient(client, {
      extensionId: EXT,
      serverName: "Invoices",
      ledger: broken,
      consent: true,
      ephemeral: false,
      trustReadOnlyHints: true,
      onLedgerError: (e) => void errors.push(e),
    });
    expect(await later.confirmShipped()).toEqual([{ requestId, outcome: "pass" }]);
    expect((await service.listAll()).items[0]!.confirmations.at(-1)).toMatchObject({ outcome: "pass", evidence: "replay" });
    expect(errors.length).toBeGreaterThan(0);
  });

  it("does not replay a tool call unless the host trusts the server's read-only hint", async () => {
    const { cr, service, requestId } = await shippedRequest();
    const result = await cr.retestAndConfirm(requestId);
    expect(result).toEqual({ outcome: "not_evaluated", tests: [{ index: 0, outcome: "not_evaluated" }], status: null });
    expect((await service.listAll()).items[0]!.confirmations).toEqual([]);
  });

  it("asks the host's policy before each call", async () => {
    const seen: boolean[] = [];
    const { cr, requestId } = await shippedRequest({
      replayPolicy: (_test, info) => {
        seen.push(info.readOnlyHint);
        return false;
      },
    });
    expect((await cr.retestAndConfirm(requestId)).outcome).toBe("not_evaluated");
    expect(seen).toEqual([true]);
  });

  it("runs nothing for a request that has not shipped", async () => {
    const ctx = await setup({ trustReadOnlyHints: true });
    const filed = await ctx.cr.submit(gap);
    if (!filed.submitted) throw new Error("not submitted");
    let calls = 0;
    const callTool = ctx.client.callTool.bind(ctx.client);
    ctx.client.callTool = (async (...args: Parameters<typeof callTool>) => ((calls += 1), callTool(...args))) as typeof callTool;
    const refused = await ctx.cr.retestAndConfirm(filed.result.requestId).then(() => null, (e: { data?: { reason?: string } }) => e);
    expect(refused?.data?.reason).toBe("not_shipped");
    expect(calls).toBe(0);
  });

  it("says a duplicate of a request still open can ship later", async () => {
    const ctx = await setup({ trustReadOnlyHints: true });
    const first = await ctx.cr.submit(gap);
    const second = await ctx.cr.submit({ ...gap, title: "Same gap, other words" }, { newProblem: true });
    if (!first.submitted || !second.submitted) throw new Error("not submitted");
    await ctx.service.transition(second.result.requestId, { status: "duplicate", duplicateOf: first.result.requestId });
    const refused = await ctx.cr.retestAndConfirm(second.result.requestId).then(() => null, (e: Error & { data?: { reason?: string } }) => e);
    expect(refused?.data?.reason).toBe("not_shipped");
    expect(refused?.message).toContain("has not shipped yet");
    expect(refused?.message).not.toContain("will not ship");
  });

  it("keeps the maintainers' message on a refused retest", async () => {
    const ctx = await setup({ trustReadOnlyHints: true });
    const filed = await ctx.cr.submit(gap);
    if (!filed.submitted) throw new Error("not submitted");
    await ctx.service.transition(filed.result.requestId, { status: "needs_info", message: "Which customer id did you pass?" });
    const refused = await ctx.cr.retestAndConfirm(filed.result.requestId).then(() => null, (e: Error & { data?: { reason?: string; status?: { status: string } } }) => e);
    expect(refused?.message).not.toContain("Which customer id did you pass?");
    expect(refused?.message).toContain("see data.status");
    expect((refused?.data?.status as { message?: string } | undefined)?.message).toBe("Which customer id did you pass?");
    expect(refused?.data?.status?.status).toBe("needs_info");
  });

  it("runs nothing when consent is off at the start, even if it comes on during the run", async () => {
    let consent = false;
    const ctx = await setup({ trustReadOnlyHints: true, consent: () => consent });
    consent = true;
    const filed = await ctx.cr.submit(gap);
    if (!filed.submitted) throw new Error("not submitted");
    consent = false;
    let calls = 0;
    const callTool = ctx.client.callTool.bind(ctx.client);
    ctx.client.callTool = (async (...args: Parameters<typeof callTool>) => ((calls += 1), callTool(...args))) as typeof callTool;
    const listTools = ctx.client.listTools.bind(ctx.client);
    ctx.client.listTools = (async (...args: Parameters<typeof listTools>) => ((consent = true), listTools(...args))) as typeof listTools;
    expect((await ctx.cr.retestAndConfirm(filed.result.requestId)).outcome).toBe("not_evaluated");
    expect(calls).toBe(0);
  });

  it("stops when consent is withdrawn before the call", async () => {
    let consent = true;
    const { cr, requestId } = await shippedRequest({ trustReadOnlyHints: true, consent: () => consent });
    consent = false;
    expect((await cr.retestAndConfirm(requestId)).outcome).toBe("not_evaluated");
  });

  it("does not make the call when consent is withdrawn while the policy is deciding", async () => {
    let consent = true;
    const { cr, service, requestId } = await shippedRequest({
      consent: () => consent,
      replayPolicy: async () => {
        consent = false;
        return true;
      },
    });
    expect(await cr.retestAndConfirm(requestId)).toEqual({ outcome: "not_evaluated", tests: [{ index: 0, outcome: "not_evaluated" }], status: null });
    expect((await service.listAll()).items[0]!.confirmations).toEqual([]);
  });
});

describe("client-side controls", () => {
  it("does not submit or act on notices without consent, and strips the notice line", async () => {
    const { cr, client, service } = await setup({ consent: false });
    expect(await cr.submit(gap)).toEqual({ submitted: false, reason: "not_enabled" });
    // Reading the server's figures sends nothing about the user, so it works before consent.
    expect(await cr.scorecard()).toMatchObject({ requests: 0, shipped: 0 });

    // The legacy tool still works for this client; the notice reaches it as text.
    const legacy = (await client.callTool({ name: "change_requests_submit", arguments: { ...gap, idempotencyKey: "k1" } })) as unknown as {
      structuredContent: { requestId: string };
    };
    await service.transition(legacy.structuredContent.requestId, { status: "triaged" });
    const result = (await client.callTool({ name: "list_invoices", arguments: {} })) as { content: { text: string }[] };
    expect(result.content.at(-1)?.text).toContain("1 of your change requests has an update");
    const seen = await cr.inspect(result);
    expect(seen.updates).toBe(0);
    expect(seen.result.content).toHaveLength(1);
    expect(seen.inbox).toBeUndefined();
  });

  it("still points out a second request about a target whose name redaction changed", async () => {
    // A different target that redacts to the same text is not mistaken for it.
    const { cr, service } = await setup();
    const about = (name: string, title: string) => ({ kind: "bug" as const, title, description: "Reading it fails.", target: { type: "resource" as const, name } });
    const file = await cr.submit(about("file:///home/example/report.txt", "The report cannot be read"));
    if (!file.submitted) throw new Error("expected a submission");
    expect((await service.recordOf(file.result.requestId)).target).toEqual({ type: "resource", name: "file://<path>" });
    expect(await cr.submit(about("file:///home/example/report.txt", "The report is cut short"))).toMatchObject({ reason: "possible_duplicate" });
    expect(await cr.submit(about("file:///home/example/other.txt", "Another file fails"))).toMatchObject({ submitted: true });
  });

  it("caps submissions per day", async () => {
    const { cr } = await setup({ dailyCap: 1 });
    expect((await cr.submit({ ...gap, target: { type: "tool", name: "a" } })).submitted).toBe(true);
    expect(await cr.submit({ ...gap, target: { type: "tool", name: "b" } })).toEqual({ submitted: false, reason: "daily_cap" });
  });

  it("matches later requests against the target a review hook changed it to", async () => {
    const { cr } = await setup({ reviewAll: true, review: (params) => ({ ...params, target: { type: "tool", name: "pay_invoice" } }) });
    const about = (name: string, title: string) => ({ kind: "bug" as const, title, description: "It fails.", target: { type: "tool" as const, name } });
    expect(await cr.submit(about("list_invoices", "Filed about the wrong tool"))).toMatchObject({ submitted: true });
    expect(await cr.submit(about("pay_invoice", "Paying fails twice"))).toMatchObject({ reason: "possible_duplicate" });
    expect(await cr.submit(about("list_invoices", "Listing is slow"))).toMatchObject({ submitted: true });
    // A reviewer who names another file is matched by that file, though both redact alike.
    const moved = await setup({ reviewAll: true, review: (params) => ({ ...params, target: { type: "resource", name: "file:///home/example/right.txt" } }) });
    const res = (name: string, title: string) => ({ kind: "bug" as const, title, description: "It fails.", target: { type: "resource" as const, name } });
    expect(await moved.cr.submit(res("file:///home/example/wrong.txt", "Filed about the wrong file"))).toMatchObject({ submitted: true });
    expect(await moved.cr.submit(res("file:///home/example/right.txt", "The right file again"))).toMatchObject({ reason: "possible_duplicate" });
    // A reviewer who changes only the words leaves the target, and its digest, alone.
    const words = await setup({ reviewAll: true, review: (params) => ({ ...params, title: `${params.title}, edited` }) });
    const file = (title: string) => ({ kind: "bug" as const, title, description: "It fails.", target: { type: "resource" as const, name: "file:///home/example/report.txt" } });
    expect(await words.cr.submit(file("The report cannot be read"))).toMatchObject({ submitted: true });
    expect(await words.cr.submit(file("The report is cut short"))).toMatchObject({ reason: "possible_duplicate" });
  });

  it("lets a review hook cancel a request", async () => {
    const { cr } = await setup({ review: () => false });
    expect(await cr.submit(gap)).toEqual({ submitted: false, reason: "cancelled" });
  });

  it("answers the model through the submission tool", async () => {
    const { cr } = await setup();
    const first = await cr.callSubmissionTool(gap);
    expect(first.content[0]!.text).toMatch(/^Filed as crq_/);
    const second = await cr.callSubmissionTool(gap);
    expect(second.content[0]!.text).toMatch(/^You already filed this gap/);
  });
});

describe("the notice for hosts that show structured content (SEP section 7)", () => {
  type Result = { content: { type: string; text: string }[]; structuredContent?: unknown; _meta?: Record<string, unknown> };

  async function shippedResult(options: Partial<ChangeRequestsClientOptions> = {}) {
    const ctx = await setup(options);
    const filed = await ctx.cr.submit(gap);
    if (!filed.submitted) throw new Error("not submitted");
    ctx.state.fixed = true;
    await ctx.service.transition(filed.result.requestId, { status: "shipped", resolution: { availability: "all", workaroundObsolete: true } });
    const result = (await ctx.client.callTool({ name: "list_invoices", arguments: {} })) as Result;
    return { ...ctx, result, requestId: filed.result.requestId };
  }

  it("keeps the server's line after the structured content", async () => {
    const { cr, result } = await shippedResult();
    const serverLine = result.content.at(-1)!.text;
    expect(serverLine).toContain("1 of your change requests has an update");
    const shown = await cr.modelContent(result);
    expect(shown).toEqual([
      { type: "text", text: JSON.stringify(result.structuredContent) },
      { type: "text", text: serverLine },
    ]);
  });

  it("builds the line from the _meta count when the text has none, naming the server's inbox tool", async () => {
    const { cr, result } = await shippedResult();
    const metaOnly = { ...result, content: result.content.slice(0, -1) };
    const shown = await cr.modelContent(metaOnly);
    expect(shown.at(-1)).toEqual({ type: "text", text: "1 of your change requests has an update. Call change_requests_list to see them." });
    expect(shown.at(-1)!.text).not.toContain(gap.title);
  });

  it("names the host's own inbox tool when given one", async () => {
    const { cr, result } = await shippedResult({ inboxToolName: "check_requests" });
    const shown = await cr.modelContent({ structuredContent: result.structuredContent, _meta: { [EXT]: { updates: 3 } } });
    expect(shown.at(-1)!.text).toBe("3 of your change requests have an update. Call check_requests to see them.");
  });

  it("adds no line when the server lists no inbox tool the model can call", async () => {
    const { cr } = await setup();
    const spy = vi.spyOn(cr as unknown as { serverHasTool: (n: string) => Promise<boolean> }, "serverHasTool").mockResolvedValue(false);
    const shown = await cr.modelContent({ structuredContent: { ok: true }, _meta: { [EXT]: { updates: 2 } } });
    expect(shown).toEqual([{ type: "text", text: '{"ok":true}' }]);
    expect(spy).toHaveBeenCalledWith("change_requests_list");
  });

  it("withholds the line without consent or in an ephemeral session (SEP section 9)", async () => {
    for (const options of [{ consent: false }, { ephemeral: true }]) {
      const { cr } = await setup(options);
      const result = {
        content: [{ type: "text", text: "[]" }, { type: "text", text: "Note from Invoices: 1 of your change requests has an update. Call change_requests_list to see them." }],
        structuredContent: { invoices: [] },
        _meta: { [EXT]: { updates: 1 } },
      };
      expect(await cr.noticeLine(result)).toBeNull();
      expect(await cr.modelContent(result)).toEqual([{ type: "text", text: '{"invoices":[]}' }]);
      expect(await cr.modelContent({ content: result.content })).toEqual([{ type: "text", text: "[]" }]);
    }
  });

  it("adds nothing when no update is announced", async () => {
    const { cr, client } = await setup();
    const result = (await client.callTool({ name: "list_invoices", arguments: {} })) as Result;
    expect(await cr.noticeLine(result)).toBeNull();
    expect(await cr.modelContent(result)).toEqual([{ type: "text", text: JSON.stringify(result.structuredContent) }]);
  });

  it("inspect() returns the line it worked out before reading the inbox", async () => {
    const { cr, result, requestId } = await shippedResult();
    const seen = await cr.inspect(result);
    expect(seen.inbox?.shipped.map((s) => s.requestId)).toEqual([requestId]);
    expect(seen.notice).toContain("1 of your change requests has an update");
    expect(seen.modelContent.at(-1)!.text).toBe(seen.notice);
  });
});

describe("protocol errors", () => {
  it("returns JSON-RPC -32602 with the spec's reason", async () => {
    const { client } = await setup();
    await expect(
      client.request({ method: "changeRequests/submit", params: { ...gap, kind: "praise", idempotencyKey: "k" } } as never, ResultSchema),
    ).rejects.toMatchObject({ code: -32602, data: { reason: "kind_unsupported" } });
    await expect(
      client.request({ method: "changeRequests/confirm", params: { requestId: "crq_nope", outcome: "pass" } } as never, ResultSchema),
    ).rejects.toMatchObject({ code: -32602, data: { reason: "not_found" } });
  });

  it("returns the first answer for a repeated idempotency key", async () => {
    const { client } = await setup();
    const params = { ...gap, idempotencyKey: "same" };
    const one = await client.request({ method: "changeRequests/submit", params } as never, ResultSchema);
    const two = await client.request({ method: "changeRequests/submit", params } as never, ResultSchema);
    expect(two).toEqual({ ...one, replayed: true });
  });
});

