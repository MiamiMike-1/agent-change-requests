import { installChangeRequests, type ChangeRequestsOptions } from "@agent-change-requests/server/middleware";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ChangeRequestsClient, LedgerError, MemoryLedger, changeRequestsCapabilities, workaroundObsolete, type ChangeRequestsClientOptions, type StatusObject } from "../src/index.js";

const EXT = "com.example/change-requests";
type Result = { content: { type: string; text: string }[]; structuredContent?: unknown; _meta?: Record<string, unknown> };

async function setup(
  serverOptions: Partial<ChangeRequestsOptions> = {},
  clientOptions: Partial<ChangeRequestsClientOptions> = {},
  ledger = new MemoryLedger(),
) {
  const server = new McpServer({ name: "invoices", version: "1.0.0" });
  const { service } = installChangeRequests(server, {
    appName: "Invoices",
    extensionId: EXT,
    store: ":memory:",
    getPrincipal: () => "user_a",
    ...serverOptions,
  });
  server.registerTool(
    "list_invoices",
    { description: "List invoices.", outputSchema: { invoices: z.array(z.string()) } },
    async () => ({ content: [{ type: "text" as const, text: "[]" }], structuredContent: { invoices: [] } }),
  );
  const consent = { consent: clientOptions.consent ?? true, ephemeral: clientOptions.ephemeral ?? false };
  const client = new Client({ name: "agent", version: "1.0.0" }, { capabilities: changeRequestsCapabilities(EXT, consent) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const shipped: string[] = [];
  const cr = new ChangeRequestsClient(client, {
    extensionId: EXT,
    ledger,
    onShipped: (s) => void shipped.push(s.requestId),
    ...clientOptions,
    ...consent,
  });
  return { service, client, cr, shipped, ledger };
}


/** Answers changeRequests/list from pages(n) for the nth call; other calls go to the server. */
function mockList(client: Client, pages: (n: number) => unknown) {
  const call = client.request.bind(client);
  let n = 0;
  client.request = (async (...args: Parameters<typeof call>) => {
    if ((args[0] as { method: string }).method === "changeRequests/list") return pages(++n);
    return call(...args);
  }) as typeof call;
  return () => n;
}

const gap = {
  kind: "missing_capability" as const,
  title: "list_invoices cannot filter by customer",
  description: "Fetching one customer's invoices means paging through all of them.",
  target: { type: "tool" as const, name: "list_invoices" },
  context: { workaround: "Filter on the client" },
};

describe("the changes line for hosts that show structured content (SEP section 12)", () => {
  async function withUnreadChange(clientOptions: Partial<ChangeRequestsClientOptions> = {}) {
    const ctx = await setup({}, clientOptions);
    await ctx.client.callTool({ name: "list_invoices", arguments: {} }); // first contact sets the start
    await ctx.service.publishChange({ version: "1.1.0", type: "deprecated", summary: "export_csv is deprecated." });
    const result = (await ctx.client.callTool({ name: "list_invoices", arguments: {} })) as Result;
    return { ...ctx, result };
  }

  it("keeps the server's changes line after the structured content", async () => {
    const { cr, result } = await withUnreadChange();
    const serverLine = result.content.at(-1)!.text;
    expect(serverLine).toBe("Note from Invoices: 1 change may affect your use of this server. Call whats_new to see them.");
    expect(await cr.modelContent(result)).toEqual([
      { type: "text", text: '{"invoices":[]}' },
      { type: "text", text: serverLine },
    ]);
  });

  it("builds the line from _meta.changes, naming the server's whats_new", async () => {
    const { cr, result } = await withUnreadChange();
    const shown = await cr.modelContent({ structuredContent: result.structuredContent, _meta: result._meta });
    expect(shown.at(-1)!.text).toBe("1 change may affect your use of this server. Call whats_new to see them.");
    const seen = await cr.inspect({ structuredContent: result.structuredContent, _meta: result._meta });
    expect(seen).toMatchObject({ changes: 1, changesNotice: "1 change may affect your use of this server. Call whats_new to see them." });
  });

  it("shows both lines when both are announced, update first", async () => {
    const { cr, result } = await withUnreadChange();
    const shown = await cr.modelContent({ structuredContent: {}, _meta: { [EXT]: { updates: 2, changes: 3 } } });
    expect(shown.slice(1).map((b) => b.text)).toEqual([
      "2 of your change requests have an update. Call change_requests_list to see them.",
      "3 changes may affect your use of this server. Call whats_new to see them.",
    ]);
    expect(result).toBeDefined();
  });

  it("shows the reminder to confirm between the update and changes lines", async () => {
    const { cr } = await withUnreadChange();
    const meta = { _meta: { [EXT]: { updates: 1, unconfirmed: 2, changes: 1 } } };
    const shown = await cr.modelContent({ structuredContent: {}, ...meta });
    expect(shown.slice(1).map((b) => b.text)).toEqual([
      "1 of your change requests has an update. Call change_requests_list to see them.",
      "2 of your shipped change requests have not been checked yet. Call change_requests_list to see which, try each one, then confirm it.",
      "1 change may affect your use of this server. Call whats_new to see them.",
    ]);
    const seen = await cr.inspect({ structuredContent: {}, _meta: { [EXT]: { unconfirmed: 2 } } });
    expect(seen).toMatchObject({ unconfirmed: 2, confirmNotice: shown[2]!.text });
  });

  it("keeps the server's reminder line and withholds it without consent", async () => {
    const line = "Note from Invoices: 1 of your shipped change requests has not been checked yet. Call change_requests_list to see which, try each one, then confirm it.";
    const result = { content: [{ type: "text", text: "[]" }, { type: "text", text: line }], structuredContent: { invoices: [] } };
    const allowed = await withUnreadChange();
    expect((await allowed.cr.modelContent(result)).at(-1)!.text).toBe(line);
    expect(await allowed.cr.inspect(result)).toMatchObject({ unconfirmed: 1, confirmNotice: line });
    const refused = await withUnreadChange({ consent: false });
    expect(await refused.cr.modelContent(result)).toEqual([{ type: "text", text: '{"invoices":[]}' }]);
    expect((await refused.cr.inspect(result)).result.content).toEqual([{ type: "text", text: "[]" }]);
  });

  it("withholds the changes line without consent", async () => {
    const { cr, result } = await withUnreadChange({ consent: false });
    expect(await cr.modelContent(result)).toEqual([{ type: "text", text: '{"invoices":[]}' }]);
    expect(await cr.modelContent({ content: result.content })).toEqual([{ type: "text", text: "[]" }]);
    expect((await cr.inspect(result)).result.content).toEqual([{ type: "text", text: "[]" }]);
  });

  it("names the host's own changes tool when given one", async () => {
    const { cr } = await withUnreadChange({ whatsNewToolName: "host_whats_new" });
    const shown = await cr.modelContent({ structuredContent: {}, _meta: { [EXT]: { changes: 2 } } });
    expect(shown.at(-1)!.text).toBe("2 changes may affect your use of this server. Call host_whats_new to see them.");
  });
});

describe("anonymous tickets", () => {
  it("returns the filed request and its ticket when the ledger cannot be read after the server filed it", async () => {
    class FlakyLedger extends MemoryLedger {
      loads = 0;
      failFrom = Infinity;
      override load() {
        if (++this.loads >= this.failFrom) throw new LedgerError("ledger.json", new Error("EACCES"));
        return super.load();
      }
    }
    const ledger = new FlakyLedger();
    const { cr } = await setup({ anonymous: true, getPrincipal: () => null }, {}, ledger);
    ledger.failFrom = ledger.loads + 2; // the duplicate check reads it once; the record after filing fails
    const filed = await cr.submit({ kind: "bug", title: "Totals are wrong", description: "The invoice total ignores tax." });
    if (!filed.submitted) throw new Error("not filed");
    expect(filed.result.ticket).toMatch(/^crt_/);
    expect(filed.notRecorded).toBeInstanceOf(LedgerError);
  });

  it("returns the filed request when the ledger cannot be written, even if onLedgerError throws, and says so to the model", async () => {
    class FullDisk extends MemoryLedger {
      full = false;
      override save(data: Parameters<MemoryLedger["save"]>[0]) {
        if (this.full) throw Object.assign(new Error("ENOSPC: no space left on device, /home/someone/x.tmp"), { code: "ENOSPC" });
        super.save(data);
      }
    }
    const ledger = new FullDisk();
    const { cr } = await setup({ anonymous: true, getPrincipal: () => null }, { onLedgerError: () => Promise.reject(new Error("log sink down")) }, ledger);
    ledger.full = true;
    const filed = await cr.submit({ kind: "bug", title: "Totals are wrong", description: "The invoice total ignores tax." });
    if (!filed.submitted) throw new Error("not filed");
    expect(filed.result.ticket).toMatch(/^crt_/);
    expect(filed.notRecorded?.message).toContain("ENOSPC");
    const tool = await cr.callSubmissionTool({ kind: "bug", title: "Other gap", description: "Another gap entirely." });
    expect(tool.isError).toBeUndefined();
    expect(tool.content[0]!.text).toMatch(/^Filed as .* could not record it/);
    expect(tool.content[0]!.text).not.toContain("/home/someone");
  });

  it("returns the server's answer after a call when the ledger cannot be read, and tells the host", async () => {
    class BrokenLedger extends MemoryLedger {
      broken = false;
      override load() {
        if (this.broken) throw new LedgerError("/home/someone/ledger.json", new Error("EACCES"));
        return super.load();
      }
    }
    const ledger = new BrokenLedger();
    const errors: unknown[] = [];
    const { cr } = await setup({}, { onLedgerError: (e) => void errors.push(e) }, ledger);
    const filed = await cr.submit({ kind: "bug", title: "Totals are wrong", description: "The invoice total ignores tax." });
    if (!filed.submitted) throw new Error("not filed");
    ledger.broken = true;
    const withdrawn = await cr.withdraw(filed.result.requestId);
    expect(withdrawn.status).toBe("withdrawn");
    expect(errors).toHaveLength(1);

    // A tool result announcing updates still comes back whole.
    const seen = await cr.inspect({ content: [{ type: "text", text: "ok" }], _meta: { [EXT]: { updates: 1 } } });
    expect(seen.inbox).toBeUndefined();
    expect(errors.length).toBeGreaterThan(1);

    const tool = await cr.callSubmissionTool({ kind: "bug", title: "Other", description: "Another gap." });
    expect(tool.isError).toBe(true);
    expect(tool.content[0]!.text).not.toContain("/home/someone");
  });

  it("keeps the ticket in the ledger, reads the request with it in a later session, and records the ship", async () => {
    const ledger = new MemoryLedger();
    const first = await setup({ anonymous: true, getPrincipal: () => null }, {}, ledger);
    const filed = await first.cr.submit(gap);
    if (!filed.submitted) throw new Error("not submitted");
    expect(filed.result.ticket).toMatch(/^crt_/);
    expect(first.cr.entries()[0]!.ticket).toBe(filed.result.ticket);
    await first.service.transition(filed.result.requestId, { status: "shipped", resolution: { availability: "all", workaroundObsolete: true } });

    // A later session with the same ledger; the server never sends an anonymous caller a notice.
    const second = await setup({ anonymous: true, getPrincipal: () => null, service: first.service }, {}, ledger);
    const app = (await second.client.callTool({ name: "list_invoices", arguments: {} })) as Result;
    expect(app._meta).toBeUndefined();
    const check = await second.cr.checkTickets();
    expect(check.shipped.map((s) => s.requestId)).toEqual([filed.result.requestId]);
    expect(second.shipped).toEqual([filed.result.requestId]);
    expect(second.cr.entries()[0]).toMatchObject({ status: "shipped", workaroundObsolete: true });
    expect((await second.cr.checkTickets()).updated).toEqual([]);

    // The ticket also confirms the shipped change (SEP section 11).
    await second.cr.confirm({ requestId: filed.result.requestId, outcome: "pass", evidence: "replay" });
    expect(second.cr.entries()[0]!.confirmed).toBe("pass");
    const card = await first.service.serverScorecard();
    expect(card.confirmations).toMatchObject({ pass: 1, ineligible: 0 });
  });

  it("keeps polling a ticketed duplicate until its original ships, and reports that as shipped", async () => {
    const anon = { anonymous: true, getPrincipal: () => null };
    const { cr, service, shipped } = await setup(anon);
    const first = await cr.submit(gap);
    const second = await cr.submit({ ...gap, title: "Filter invoices by customer", description: "Same gap, other words." }, { newProblem: true });
    if (!first.submitted || !second.submitted) throw new Error("not filed");
    await service.transition(second.result.requestId, { status: "duplicate", duplicateOf: first.result.requestId });

    const merged = await cr.checkTickets();
    expect(merged.updated.map((s) => s.requestId)).toEqual([second.result.requestId]);
    expect(cr.entries().find((e) => e.requestId === second.result.requestId)).toMatchObject({ status: "duplicate", originalStatus: "received" });

    await service.transition(first.result.requestId, { status: "shipped", resolution: { availability: "all", workaroundObsolete: true } });
    const done = await cr.checkTickets();
    expect(done.shipped.map((s) => s.requestId).sort()).toEqual([first.result.requestId, second.result.requestId].sort());
    expect(shipped.sort()).toEqual([first.result.requestId, second.result.requestId].sort());
    expect(cr.entries().every((e) => e.workaroundObsolete)).toBe(true);
    // Both finished: nothing is polled again.
    expect(await cr.checkTickets()).toEqual({ updated: [], shipped: [] });
  });

  it("reads a duplicate the ledger has no original status for", async () => {
    const ledger = new MemoryLedger();
    const { cr, service } = await setup({ anonymous: true, getPrincipal: () => null }, {}, ledger);
    const first = await cr.submit(gap);
    const second = await cr.submit({ ...gap, title: "Filter invoices by customer", description: "Same gap, other words." }, { newProblem: true });
    if (!first.submitted || !second.submitted) throw new Error("not filed");
    await service.transition(second.result.requestId, { status: "duplicate", duplicateOf: first.result.requestId });
    // As a 0.7.7 ledger, or a server that merged it on submission, would have it.
    const data = ledger.load();
    data.requests[second.result.requestId]!.status = "duplicate";
    ledger.save(data);
    const check = await cr.checkTickets();
    expect(check.updated.map((s) => s.requestId)).toEqual([second.result.requestId]);
    expect(cr.entries().find((e) => e.requestId === second.result.requestId)?.originalStatus).toBe("received");
  });

  it("confirms an anonymous request when the ledger fails once, using the ticket it reads next", async () => {
    const ledger = new MemoryLedger();
    const { cr, service } = await setup({ anonymous: true, getPrincipal: () => null }, { replayPolicy: () => true }, ledger);
    const filed = await cr.submit({ ...gap, acceptanceTests: [{ call: { method: "tools/call", params: { name: "list_invoices", arguments: {} } } }] });
    if (!filed.submitted) throw new Error("not filed");
    await service.transition(filed.result.requestId, { status: "shipped", resolution: { availability: "all" } });
    const load = ledger.load.bind(ledger);
    let failures = 1;
    ledger.load = () => {
      if (failures-- > 0) throw new Error("busy");
      return load();
    };
    // The first read fails, so the tests come from the server and need the ticket.
    const result = await cr.retestAndConfirm(filed.result.requestId);
    expect(result.outcome).toBe("pass");
    expect((await service.listAll()).items[0]!.confirmations).toHaveLength(1);
  });

  it("fails as before when no ticket could be read", async () => {
    const ledger = new MemoryLedger();
    const { cr } = await setup({ anonymous: true, getPrincipal: () => null }, {}, ledger);
    const filed = await cr.submit(gap);
    if (!filed.submitted) throw new Error("not filed");
    const data = ledger.load();
    data.requests[filed.result.requestId]!.ticket = "crt_not_a_real_ticket";
    ledger.save(data);
    // The server says there is no such request: reported under failed, not thrown.
    expect((await cr.checkTickets()).failed).toHaveLength(1);
  });

  it("reads every other ticket when one cannot be read", async () => {
    const ledger = new MemoryLedger();
    const { cr, service, shipped } = await setup({ anonymous: true, getPrincipal: () => null }, {}, ledger);
    const lost = await cr.submit({ kind: "bug", title: "Totals are wrong", description: "The invoice total ignores tax." });
    const kept = await cr.submit(gap);
    if (!lost.submitted || !kept.submitted) throw new Error("not filed");
    const data = ledger.load();
    data.requests[lost.result.requestId]!.ticket = "crt_not_a_real_ticket";
    ledger.save(data);
    await service.transition(kept.result.requestId, { status: "shipped", resolution: { availability: "all", workaroundObsolete: true } });

    const check = await cr.checkTickets();
    expect(check.failed?.map((f) => f.requestId)).toEqual([lost.result.requestId]);
    expect(check.shipped.map((s) => s.requestId)).toEqual([kept.result.requestId]);
    expect(shipped).toEqual([kept.result.requestId]);
  });

  it("does not file the same gap twice while the anonymous request is open", async () => {
    const { cr } = await setup({ anonymous: true, getPrincipal: () => null });
    expect((await cr.submit(gap)).submitted).toBe(true);
    expect(await cr.submit(gap)).toMatchObject({ submitted: false, reason: "already_filed" });
  });
});

describe("inbox and replays across sessions", () => {
  it("reports a request filed in another session without taking it over", async () => {
    const first = await setup();
    const filed = await first.cr.submit(gap);
    if (!filed.submitted) throw new Error("not filed");
    await first.service.transition(filed.result.requestId, { status: "shipped", resolution: { availability: "all", workaroundObsolete: true } });

    const second = await setup({ service: first.service });
    const check = await second.cr.checkInbox();
    expect(check.updated.map((s) => s.requestId)).toEqual([filed.result.requestId]);
    // That session's workaround is its own to retire.
    expect(second.shipped).toEqual([]);
    expect(second.cr.entries()).toEqual([]);
  });

  it("adopts a request already confirmed elsewhere without calling onShipped", async () => {
    const first = await setup();
    const filed = await first.cr.submit(gap);
    if (!filed.submitted) throw new Error("not filed");
    await first.service.transition(filed.result.requestId, { status: "shipped", resolution: { availability: "all", workaroundObsolete: true } });
    await first.cr.confirm({ requestId: filed.result.requestId, outcome: "pass", evidence: "replay" });

    const second = await setup({ service: first.service });
    await second.cr.checkInbox();
    expect(second.shipped).toEqual([]);
  });

  it("counts a replay the ledger never recorded (the first answer was lost)", async () => {
    const one = await setup();
    const filed = await one.cr.submit({ ...gap, idempotencyKey: "key-2" });
    if (!filed.submitted) throw new Error("not filed");
    const errors: Error[] = [];
    // A synchronous reporter that returns a value still type-checks.
    const two = await setup({ service: one.service }, { onLedgerError: (e) => errors.push(e) });
    const again = await two.cr.submit({ ...gap, idempotencyKey: "key-2" });
    if (!again.submitted) throw new Error("not sent");
    expect(again.result.replayed).toBe(true);
    expect(Object.values(two.ledger.load().submissions)).toEqual([1]);
    expect(errors).toEqual([]);
  });

  it("does not count a replayed submission again, and records where it stands now", async () => {
    const { cr, service, ledger } = await setup();
    const filed = await cr.submit({ ...gap, idempotencyKey: "key-1" });
    if (!filed.submitted) throw new Error("not filed");
    await service.transition(filed.result.requestId, { status: "triaged" });

    const again = await cr.submit({ ...gap, title: "list_invoices cannot filter by customer (retry)", idempotencyKey: "key-1" }, { newProblem: true });
    if (!again.submitted) throw new Error(`not sent: ${JSON.stringify(again)}`);
    expect(again.result).toMatchObject({ requestId: filed.result.requestId, replayed: true, status: "triaged" });
    const data = ledger.load();
    expect(Object.values(data.submissions)).toEqual([1]);
    expect(data.requests[filed.result.requestId]).toMatchObject({ status: "triaged", workaround: gap.context.workaround, title: gap.title });
  });

  it("fills in an entry recorded without this call's details, and counts it once", async () => {
    const one = await setup();
    const filed = await one.cr.submit({ ...gap, idempotencyKey: "key-4" });
    if (!filed.submitted) throw new Error("not filed");
    const two = await setup({ service: one.service });
    // As a 0.7.7 ledger, or a save that lost its details, might hold it.
    const data = two.ledger.load();
    data.requests[filed.result.requestId] = { requestId: filed.result.requestId, title: gap.title, status: "triaged", submittedAt: "t", updatedAt: "t" };
    two.ledger.save(data);
    await two.cr.submit({ ...gap, idempotencyKey: "key-4" });
    expect(Object.values(two.ledger.load().submissions)).toEqual([1]);
    expect(two.ledger.load().requests[filed.result.requestId]).toMatchObject({ workaround: gap.context.workaround, target: gap.target });
  });

  it("keeps a maintainer's question for the inbox check after a replay from a fresh client", async () => {
    const one = await setup();
    const filed = await one.cr.submit({ ...gap, idempotencyKey: "key-q1" });
    if (!filed.submitted) throw new Error("not filed");
    const id = filed.result.requestId;
    await one.service.transition(id, { status: "needs_info", message: "Which customer field?" });

    const two = await setup({ service: one.service });
    const again = await two.cr.submit({ ...gap, idempotencyKey: "key-q1" });
    if (!again.submitted) throw new Error("not sent");
    expect(again.result).toMatchObject({ replayed: true, status: "needs_info" });
    // The replay hands the question over, and leaves the server's update unread.
    expect(again.current).toMatchObject({ requestId: id, message: "Which customer field?" });
    expect((await one.service.listAll()).items[0]!.unread).toBe(true);
    const check = await two.cr.checkInbox();
    expect(check.updated.map((s) => [s.requestId, s.message])).toEqual([[id, "Which customer field?"]]);
    // Reported once.
    expect((await two.cr.checkInbox()).updated).toEqual([]);
  });

  it("keeps the question for the inbox check when the server cannot leave it unread", async () => {
    // A server from before markSeen: the replay's read clears its notice.
    const first = await setup();
    const filed = await first.cr.submit({ ...gap, idempotencyKey: "key-q2" });
    if (!filed.submitted) throw new Error("not filed");
    const id = filed.result.requestId;
    await first.service.transition(id, { status: "needs_info", message: "Which customer field?" });
    const one = await setup({ service: first.service });
    one.cr.specVersion = () => "2026.12.08";
    const again = await one.cr.submit({ ...gap, idempotencyKey: "key-q2" });
    if (!again.submitted) throw new Error("not sent");
    expect((await first.service.listAll()).items[0]!.unread).toBe(false);
    expect(one.cr.entries().find((e) => e.requestId === id)).toMatchObject({ status: "needs_info", unseen: true });
    const check = await one.cr.checkInbox();
    expect(check.updated.map((s) => s.message)).toEqual(["Which customer field?"]);
    expect((await one.cr.checkInbox()).updated).toEqual([]);
    expect(one.cr.entries().find((e) => e.requestId === id)!.unseen).toBe(false);
  });

  it("keeps a question on an anonymous request for checkTickets after a replay", async () => {
    const { cr, service } = await setup({ anonymous: true, getPrincipal: () => null });
    const filed = await cr.submit({ ...gap, idempotencyKey: "3f0c9a52-7d1e-4b8a-9c66-0a1b2c3d4e5f" });
    if (!filed.submitted) throw new Error("not filed");
    const id = filed.result.requestId;
    await service.transition(id, { status: "declined", message: "Out of scope: use the export." });
    const again = await cr.submit({ ...gap, idempotencyKey: "3f0c9a52-7d1e-4b8a-9c66-0a1b2c3d4e5f" });
    if (!again.submitted) throw new Error(`not sent: ${JSON.stringify(again)}`);
    expect(again.result.status).toBe("declined");
    // A second retry, and a later submit's duplicate check, are not the requester collecting it.
    await cr.submit({ ...gap, idempotencyKey: "3f0c9a52-7d1e-4b8a-9c66-0a1b2c3d4e5f" });
    await cr.submit({ ...gap, title: "Another gap on the same tool" }, { newProblem: true });
    const check = await cr.checkTickets();
    expect(check.updated.map((s) => s.message)).toContain("Out of scope: use the export.");
    expect((await cr.checkTickets()).updated.map((s) => s.message)).not.toContain("Out of scope: use the export.");
  });

  it("keeps the question when the inbox check that read it fails, and through a verification run", async () => {
    const one = await setup();
    const filed = await one.cr.submit({ ...gap, idempotencyKey: "key-q5" });
    if (!filed.submitted) throw new Error("not filed");
    await one.service.transition(filed.result.requestId, { status: "declined", message: "Not planned." });
    const two = await setup({ service: one.service });
    two.cr.specVersion = () => "2026.12.08";
    await two.cr.submit({ ...gap, idempotencyKey: "key-q5" });
    await two.cr.pendingVerification();
    // A second page that fails: the check throws, and the question is still owed.
    const call = two.client.request.bind(two.client);
    let lists = 0;
    two.client.request = (async (...args: Parameters<typeof call>) => {
      const req = args[0] as { method: string; params?: { cursor?: string } };
      if (req.method !== "changeRequests/list") return call(...args);
      lists += 1;
      if (lists === 2) throw new Error("connection lost");
      const page = (await call(...args)) as { requests: unknown[] };
      return lists === 1 ? { ...page, nextCursor: "more" } : page;
    }) as typeof call;
    await expect(two.cr.checkInbox()).rejects.toThrow("connection lost");
    expect((await two.cr.checkInbox()).updated.map((s) => s.message)).toEqual(["Not planned."]);
    expect((await two.cr.checkInbox()).updated).toEqual([]);
  });

  it("keeps the question through a second retry of the same key", async () => {
    const one = await setup();
    const filed = await one.cr.submit({ ...gap, idempotencyKey: "key-q4" });
    if (!filed.submitted) throw new Error("not filed");
    await one.service.transition(filed.result.requestId, { status: "declined", message: "Not planned." });
    const two = await setup({ service: one.service });
    await two.cr.submit({ ...gap, idempotencyKey: "key-q4" });
    await two.cr.submit({ ...gap, idempotencyKey: "key-q4" });
    expect((await two.cr.checkInbox()).updated.map((s) => s.message)).toEqual(["Not planned."]);
    expect((await two.cr.checkInbox()).updated).toEqual([]);
  });

  it("tells the host when a replay finds the request has shipped", async () => {
    const { cr, service, shipped } = await setup();
    const filed = await cr.submit({ ...gap, idempotencyKey: "key-3" });
    if (!filed.submitted) throw new Error("not filed");
    await service.transition(filed.result.requestId, { status: "shipped", resolution: { availability: "all", workaroundObsolete: true } });
    const again = await cr.submit({ ...gap, idempotencyKey: "key-3" });
    if (!again.submitted) throw new Error("not sent");
    expect(again.result.status).toBe("shipped");
    expect(shipped).toEqual([filed.result.requestId]);
    const tool = await cr.callSubmissionTool({ ...gap, idempotencyKey: "key-3" });
    expect(tool.content[0]!.text).toBe(`Already filed as ${filed.result.requestId}, which is shipped.`);
  });

  it("returns a replay that found a shipment even when onShipped rejects", async () => {
    const { cr, service } = await setup({}, { onShipped: () => Promise.reject(new Error("host bug")) });
    const filed = await cr.submit({ ...gap, idempotencyKey: "key-5" });
    if (!filed.submitted) throw new Error("not filed");
    await service.transition(filed.result.requestId, { status: "shipped", resolution: { availability: "all", workaroundObsolete: true } });
    const again = await cr.submit({ ...gap, idempotencyKey: "key-5" });
    expect(again).toMatchObject({ submitted: true, result: { requestId: filed.result.requestId, status: "shipped" } });
  });

  it("reports what earlier pages changed when a later inbox page fails", async () => {
    const { cr, client, shipped, ledger } = await setup();
    const data = ledger.load();
    data.requests["crq_page1"] = { requestId: "crq_page1", title: "t", status: "planned", submittedAt: "t", updatedAt: "t" };
    ledger.save(data);
    const page1: StatusObject = { requestId: "crq_page1", status: "shipped", updatedAt: "2026-12-09T00:00:00Z", demand: 1, title: "t", resolution: { availability: "all", workaroundObsolete: true } };
    mockList(client, (n) => {
      if (n === 1) return { requests: [page1], nextCursor: "c2" };
      throw new Error("page 2 failed");
    });
    await expect(cr.checkInbox()).rejects.toThrow("page 2 failed");
    expect(shipped).toEqual(["crq_page1"]);
  });

  it("never lets a request id from the server reach Object.prototype", async () => {
    const { cr, client } = await setup();
    const evil = { requestId: "__proto__", status: "shipped", updatedAt: "pwned", demand: 1, resolution: { availability: "all", workaroundObsolete: true } } as StatusObject;
    const ctor = { ...evil, requestId: "constructor" } as StatusObject;
    mockList(client, () => ({ requests: [evil, ctor] }));
    const check = await cr.checkInbox();
    expect(check.updated.map((s) => s.requestId)).toEqual(["__proto__", "constructor"]);
    expect(({} as Record<string, unknown>)["updatedAt"]).toBeUndefined();
    expect((Object as unknown as Record<string, unknown>)["updatedAt"]).toBeUndefined();
    expect(cr.entries()).toEqual([]);
  });

  it("keeps a replay's newer status when the first answer arrives late, and counts once", async () => {
    const { cr, service, client, ledger } = await setup();
    // Hold back the first submit's answer until a replay of the same key has been recorded.
    const call = client.request.bind(client);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let first = true;
    client.request = (async (...args: Parameters<typeof call>) => {
      const answer = await call(...args);
      if (first && (args[0] as { method: string }).method === "changeRequests/submit") {
        first = false;
        await held;
      }
      return answer;
    }) as typeof call;
    const late = cr.submit({ ...gap, idempotencyKey: "key-late" });
    await new Promise((r) => setTimeout(r, 20));
    const [row] = (await service.listAll()).items;
    await service.transition(row!.requestId, { status: "shipped", resolution: { availability: "all", workaroundObsolete: true } });
    const replay = await cr.submit({ ...gap, idempotencyKey: "key-late" });
    expect(replay).toMatchObject({ submitted: true, result: { replayed: true, status: "shipped" } });
    release();
    await late;
    const data = ledger.load();
    expect(Object.values(data.submissions)).toEqual([1]);
    expect(data.requests[row!.requestId]).toMatchObject({ status: "shipped", workaroundObsolete: true });
  });

  it("gives onShipped a replay's refreshed entry, with its workaround and tests", async () => {
    const seen: unknown[] = [];
    const one = await setup();
    const filed = await one.cr.submit({ ...gap, idempotencyKey: "key-6" });
    if (!filed.submitted) throw new Error("not filed");
    await one.service.transition(filed.result.requestId, { status: "shipped", resolution: { availability: "all", workaroundObsolete: true } });
    const two = await setup({ service: one.service }, { onShipped: (_s, entry) => void seen.push(entry) });
    await two.cr.submit({ ...gap, idempotencyKey: "key-6" });
    expect(seen).toEqual([expect.objectContaining({ requestId: filed.result.requestId, workaround: gap.context.workaround, workaroundObsolete: true, status: "shipped" })]);
  });

  it("still tells the host to retire its workaround when another session confirmed the fix", async () => {
    const first = await setup();
    const filed = await first.cr.submit(gap);
    if (!filed.submitted) throw new Error("not filed");
    await first.service.transition(filed.result.requestId, { status: "shipped", resolution: { availability: "all", workaroundObsolete: true } });
    const second = await setup({ service: first.service });
    await second.cr.confirm({ requestId: filed.result.requestId, outcome: "pass", evidence: "replay" });
    await first.cr.checkInbox();
    expect(first.shipped).toEqual([filed.result.requestId]);
    expect(first.cr.entries()).toEqual([expect.objectContaining({ status: "shipped", confirmed: "pass", workaroundObsolete: true })]);
    await first.cr.checkInbox();
    expect(first.shipped).toHaveLength(1);
  });

  it("keeps a replay of another draft under the same key off this draft's fingerprint and workaround", async () => {
    const one = await setup();
    const filed = await one.cr.submit({ ...gap, idempotencyKey: "key-7" });
    if (!filed.submitted) throw new Error("not filed");
    const two = await setup({ service: one.service });
    const other = { kind: "bug" as const, title: "Totals ignore tax", description: "The total leaves out tax.", context: { workaround: "Add tax by hand" } };
    const again = await two.cr.submit({ ...other, idempotencyKey: "key-7" });
    if (!again.submitted) throw new Error("not sent");
    expect(again.result.replayed).toBe(true);
    const entry = two.ledger.load().requests[filed.result.requestId]!;
    expect(entry.fingerprint).toBeUndefined();
    expect(entry.workaround).toBeUndefined();
    // The other problem is still filed when it is sent with a fresh key.
    expect((await two.cr.submit(other)).submitted).toBe(true);
  });

  it("stops reading a ticket the server says names no request", async () => {
    const ledger = new MemoryLedger();
    const { cr, client } = await setup({ anonymous: true, getPrincipal: () => null }, {}, ledger);
    const filed = await cr.submit(gap);
    if (!filed.submitted) throw new Error("not filed");
    const data = ledger.load();
    data.requests[filed.result.requestId]!.ticket = "crt_not_a_real_ticket";
    ledger.save(data);
    expect((await cr.checkTickets()).failed).toHaveLength(1);
    expect(ledger.load().requests[filed.result.requestId]!.unreadable).toBe(true);
    expect(await cr.checkTickets()).toEqual({ updated: [], shipped: [] });
    void client;
  });

  it("lists a duplicate whose original shipped as waiting for verification", async () => {
    const { cr, service } = await setup();
    const first = await cr.submit(gap);
    const second = await cr.submit({ ...gap, title: "Filter invoices by customer", description: "Same gap, other words." }, { newProblem: true });
    if (!first.submitted || !second.submitted) throw new Error("not filed");
    await service.transition(second.result.requestId, { status: "duplicate", duplicateOf: first.result.requestId });
    await service.transition(first.result.requestId, { status: "shipped", resolution: { availability: "all" } });
    expect((await cr.pendingVerification()).map((s) => s.requestId).sort()).toEqual([first.result.requestId, second.result.requestId].sort());
  });

  it("rejects a get answer that is not a status of the request asked for", async () => {
    const { cr, client } = await setup();
    const filed = await cr.submit(gap);
    if (!filed.submitted) throw new Error("not filed");
    const call = client.request.bind(client);
    client.request = (async (...args: Parameters<typeof call>) => {
      if ((args[0] as { method: string }).method === "changeRequests/get") return { requestId: "crq_other", status: "shipped", updatedAt: "t" };
      return call(...args);
    }) as typeof call;
    await expect(cr.get(filed.result.requestId)).rejects.toThrow("not a status of that request");
    expect(cr.entries()[0]!.status).toBe("received");
  });

  it("polls a ticket again once a replay recovers it", async () => {
    const ledger = new MemoryLedger();
    const { cr } = await setup({ anonymous: true, getPrincipal: () => null }, {}, ledger);
    const filed = await cr.submit({ ...gap, idempotencyKey: "key-8-6f1e2d3c4b5a69788796a5b4c3d2e1f0" });
    if (!filed.submitted) throw new Error("not filed");
    const data = ledger.load();
    const good = data.requests[filed.result.requestId]!.ticket;
    data.requests[filed.result.requestId]!.ticket = "crt_not_a_real_ticket";
    ledger.save(data);
    expect((await cr.checkTickets()).failed).toHaveLength(1);
    const fixed = ledger.load();
    fixed.requests[filed.result.requestId]!.ticket = good;
    ledger.save(fixed);
    await cr.submit({ ...gap, idempotencyKey: "key-8-6f1e2d3c4b5a69788796a5b4c3d2e1f0" });
    expect(ledger.load().requests[filed.result.requestId]!.unreadable).toBe(false);
  });

  it("calls onShipped from a replay of a request another session already confirmed", async () => {
    const one = await setup();
    const filed = await one.cr.submit({ ...gap, idempotencyKey: "key-9-6f1e2d3c4b5a69788796a5b4c3d2e1f0" });
    if (!filed.submitted) throw new Error("not filed");
    await one.service.transition(filed.result.requestId, { status: "shipped", resolution: { availability: "all", workaroundObsolete: true } });
    await one.cr.confirm({ requestId: filed.result.requestId, outcome: "pass", evidence: "replay" });
    const two = await setup({ service: one.service });
    await two.cr.submit({ ...gap, idempotencyKey: "key-9-6f1e2d3c4b5a69788796a5b4c3d2e1f0" });
    expect(two.shipped).toEqual([filed.result.requestId]);
  });

  it("reports a request listed on two pages once, with its later status", async () => {
    const { cr, client, shipped, ledger } = await setup();
    const data = ledger.load();
    data.requests["crq_moved"] = { requestId: "crq_moved", title: "t", status: "triaged", submittedAt: "t", updatedAt: "t" };
    ledger.save(data);
    const planned: StatusObject = { requestId: "crq_moved", status: "planned", updatedAt: "2026-12-09T00:00:00Z", demand: 1 };
    const done: StatusObject = { ...planned, status: "shipped", updatedAt: "2026-12-09T01:00:00Z", resolution: { availability: "all", workaroundObsolete: true } };
    mockList(client, (n) => (n === 1 ? { requests: [planned], nextCursor: "c2" } : { requests: [done] }));
    const check = await cr.checkInbox();
    expect(check.updated).toEqual([done]);
    expect(shipped).toEqual(["crq_moved"]);
  });

  it("records a submission whose status it does not know as received", async () => {
    const { cr, client, ledger } = await setup();
    const call = client.request.bind(client);
    client.request = (async (...args: Parameters<typeof call>) => {
      const answer = (await call(...args)) as Record<string, unknown>;
      return (args[0] as { method: string }).method === "changeRequests/submit" ? { ...answer, status: "queued" } : answer;
    }) as typeof call;
    const filed = await cr.submit(gap);
    expect(filed).toMatchObject({ submitted: true, result: { status: "received" } });
    expect(Object.values(ledger.load().requests)).toHaveLength(1);
  });

  it("counts replays of other drafts under one key once", async () => {
    const one = await setup();
    const filed = await one.cr.submit({ ...gap, idempotencyKey: "key-10" });
    if (!filed.submitted) throw new Error("not filed");
    const two = await setup({ service: one.service });
    for (const n of [1, 2, 3]) await two.cr.submit({ ...gap, title: `Draft ${n}`, idempotencyKey: "key-10" }, { newProblem: true });
    expect(Object.values(two.ledger.load().submissions)).toEqual([1]);
  });

  it("does not run a test with an unsupported method or a malformed expect", async () => {
    const { cr, service, client } = await setup({}, { replayPolicy: () => true });
    const filed = await cr.submit(gap);
    if (!filed.submitted) throw new Error("not filed");
    await service.transition(filed.result.requestId, { status: "shipped", resolution: { availability: "all" } });
    const call = client.request.bind(client);
    const ran: string[] = [];
    client.request = (async (...args: Parameters<typeof call>) => {
      const method = (args[0] as { method: string }).method;
      ran.push(method);
      const answer = (await call(...args)) as Record<string, unknown>;
      if (method === "changeRequests/get")
        return { ...answer, acceptanceTests: [{ call: { method: "prompts/gets", params: {} } }, { call: { method: "tools/call", params: { name: "list_invoices" } }, expect: { textContains: "x" } }] };
      return answer;
    }) as typeof call;
    await expect(cr.retestAndConfirm(filed.result.requestId)).rejects.toThrow("No acceptance tests");
    expect(ran).not.toContain("prompts/gets");
    expect(ran).not.toContain("tools/call");
  });

  it("verifies a duplicate from a fresh session with the tests the server keeps for it", async () => {
    const { cr, service, client } = await setup({}, { replayPolicy: () => true });
    const tests = [{ call: { method: "tools/call" as const, params: { name: "list_invoices", arguments: {} } } }];
    const first = await cr.submit(gap);
    const second = await cr.submit({ ...gap, title: "Filter invoices by customer", description: "Same gap, other words.", acceptanceTests: tests }, { newProblem: true });
    if (!first.submitted || !second.submitted) throw new Error("not filed");
    await service.transition(second.result.requestId, { status: "duplicate", duplicateOf: first.result.requestId });
    await service.transition(first.result.requestId, { status: "shipped", resolution: { availability: "all" } });
    const later = new ChangeRequestsClient(client, { extensionId: EXT, ledger: new MemoryLedger(), consent: true, ephemeral: false, replayPolicy: () => true });
    const results = await later.confirmShipped();
    expect(results).toContainEqual({ requestId: second.result.requestId, outcome: "pass" });
    expect(results).toContainEqual({ requestId: first.result.requestId, outcome: "no_tests" });
  });

  it("fails a verification run when the connection drops", async () => {
    const { cr, service, client } = await setup({}, { replayPolicy: () => true });
    const tests = [{ call: { method: "tools/call" as const, params: { name: "list_invoices", arguments: {} } } }];
    const filed = await cr.submit({ ...gap, acceptanceTests: tests });
    if (!filed.submitted) throw new Error("not filed");
    await service.transition(filed.result.requestId, { status: "shipped", resolution: { availability: "all" } });
    const call = client.request.bind(client);
    client.request = (async (...args: Parameters<typeof call>) => {
      if ((args[0] as { method: string }).method === "changeRequests/confirm") throw new Error("Not connected");
      return call(...args);
    }) as typeof call;
    await expect(cr.confirmShipped()).rejects.toThrow("Not connected");
  });

  it("does not take a targeted draft's fingerprint onto a replayed request filed without a target", async () => {
    const { target: _t, ...untargeted } = gap;
    const one = await setup();
    const filed = await one.cr.submit({ ...untargeted, idempotencyKey: "key-11" });
    if (!filed.submitted) throw new Error("not filed");
    await one.service.transition(filed.result.requestId, { status: "shipped", resolution: { availability: "all" } });
    const two = await setup({ service: one.service });
    await two.cr.submit({ ...gap, idempotencyKey: "key-11" });
    expect(two.ledger.load().requests[filed.result.requestId]!.fingerprint).toBeUndefined();
  });

  it("goes on past one request whose answer it cannot use, and fails the run on an expired session or a lost tool list", async () => {
    const { cr, service, client } = await setup({}, { replayPolicy: () => true });
    const tests = [{ call: { method: "tools/call" as const, params: { name: "list_invoices", arguments: {} } } }];
    const bad = await cr.submit(gap);
    const good = await cr.submit({ ...gap, title: "Totals ignore tax", description: "Tax is left out.", target: { type: "tool" as const, name: "totals" }, acceptanceTests: tests }, { newProblem: true });
    if (!bad.submitted || !good.submitted) throw new Error("not filed");
    for (const id of [bad.result.requestId, good.result.requestId]) await service.transition(id, { status: "shipped", resolution: { availability: "all" } });
    const call = client.request.bind(client);
    let mode: "garbled" | "expired" | "no-tools" = "garbled";
    client.request = (async (...args: Parameters<typeof call>) => {
      const method = (args[0] as { method: string }).method;
      const params = (args[0] as { params?: { requestId?: string } }).params;
      if (mode === "garbled" && method === "changeRequests/get" && params?.requestId === bad.result.requestId) return { foo: 1 };
      if (mode === "garbled" && method === "changeRequests/list") {
        // Tests it cannot use, so the client reads the request, and that answer is garbled too.
        const page = (await call(...args)) as { requests: { requestId: string; acceptanceTests?: unknown }[] };
        return { ...page, requests: page.requests.map((r) => (r.requestId === bad.result.requestId ? { ...r, acceptanceTests: "oops" } : r)) };
      }
      if (mode === "expired" && method === "changeRequests/confirm") throw Object.assign(new Error("Sign in again."), { code: -32602, data: { reason: "unauthenticated" } });
      if (mode === "no-tools" && method === "tools/list") throw new Error("Not connected");
      return call(...args);
    }) as typeof call;
    const results = await cr.confirmShipped();
    expect(results).toContainEqual({ requestId: bad.result.requestId, outcome: "not_evaluated" });
    expect(results).toContainEqual({ requestId: good.result.requestId, outcome: "pass" });
    const again = await cr.submit({ ...gap, title: "Export drops rows", description: "Rows go missing.", target: { type: "tool" as const, name: "export" }, acceptanceTests: tests }, { newProblem: true });
    if (!again.submitted) throw new Error("not filed");
    await service.transition(again.result.requestId, { status: "shipped", resolution: { availability: "all" } });
    mode = "no-tools";
    await expect(cr.confirmShipped()).rejects.toThrow("Not connected");
    mode = "expired";
    await expect(cr.confirmShipped()).rejects.toThrow("Sign in again.");
  });

  it("judges a request on two verification pages by its later copy", async () => {
    const { cr } = await setup();
    const open: StatusObject = { requestId: "crq_twice", status: "shipped", updatedAt: "t1", demand: 1 };
    const done: StatusObject = { ...open, updatedAt: "t2", confirmation: { outcome: "pass", confirmedAt: "t2" } };
    let calls = 0;
    cr.list = async () => (++calls === 1 ? { requests: [open], nextCursor: "c2" } : { requests: [done] });
    expect(await cr.pendingVerification()).toEqual([]);
  });

  it("never takes a replayed draft's tests onto the filed request", async () => {
    const { cr, ledger } = await setup();
    const filed = await cr.submit({ ...gap, idempotencyKey: "key-12" });
    if (!filed.submitted) throw new Error("not filed");
    const data = ledger.load();
    delete data.requests[filed.result.requestId]!.fingerprint;
    delete data.requests[filed.result.requestId]!.acceptanceTests;
    ledger.save(data);
    await cr.submit({ ...gap, idempotencyKey: "key-12", acceptanceTests: [{ call: { method: "tools/call", params: { name: "list_invoices" } } }] });
    expect(ledger.load().requests[filed.result.requestId]!.acceptanceTests).toBeUndefined();
  });

  it("sends no verdict for a test whose call timed out, and rejects a list without requests", async () => {
    const { cr, service, client } = await setup({}, { replayPolicy: () => true });
    const tests = [{ call: { method: "tools/call" as const, params: { name: "list_invoices", arguments: {} } }, expect: { isError: true } }];
    const filed = await cr.submit({ ...gap, acceptanceTests: tests });
    if (!filed.submitted) throw new Error("not filed");
    await service.transition(filed.result.requestId, { status: "shipped", resolution: { availability: "all" } });
    const call = client.request.bind(client);
    client.request = (async (...args: Parameters<typeof call>) => {
      if ((args[0] as { method: string }).method === "tools/call") throw Object.assign(new Error("Request timed out"), { code: -32001 });
      return call(...args);
    }) as typeof call;
    await expect(cr.confirmShipped()).rejects.toThrow("Request timed out");
    expect((await service.listAll()).items[0]!.confirmations).toEqual([]);
    cr.list = (async () => ({})) as never;
    client.request = (async (...args: Parameters<typeof call>) =>
      (args[0] as { method: string }).method === "changeRequests/list" ? {} : call(...args)) as typeof call;
    const fresh = new ChangeRequestsClient(client, { extensionId: EXT, ledger: new MemoryLedger(), consent: true, ephemeral: false });
    await expect(fresh.checkInbox()).rejects.toThrow("no requests list");
  });

  it("recovers an exact replay of a request filed without a target", async () => {
    const { target: _t, ...untargeted } = gap;
    const one = await setup();
    const filed = await one.cr.submit({ ...untargeted, idempotencyKey: "key-13" });
    if (!filed.submitted) throw new Error("not filed");
    const two = await setup({ service: one.service });
    await two.cr.submit({ ...untargeted, idempotencyKey: "key-13" });
    expect(two.ledger.load().requests[filed.result.requestId]).toMatchObject({ workaround: gap.context.workaround });
    expect(await two.cr.submit(untargeted)).toMatchObject({ submitted: false, reason: "already_filed" });
  });

  it("counts a tool's own -32000 error answer as an error result", async () => {
    const { cr, service, client } = await setup({}, { replayPolicy: () => true });
    const tests = [{ call: { method: "tools/call" as const, params: { name: "list_invoices", arguments: {} } }, expect: { isError: true } }];
    const filed = await cr.submit({ ...gap, acceptanceTests: tests });
    if (!filed.submitted) throw new Error("not filed");
    await service.transition(filed.result.requestId, { status: "shipped", resolution: { availability: "all" } });
    const call = client.request.bind(client);
    client.request = (async (...args: Parameters<typeof call>) => {
      if ((args[0] as { method: string }).method === "tools/call") throw Object.assign(new Error("MCP error -32000: upstream unavailable"), { code: -32000 });
      return call(...args);
    }) as typeof call;
    expect(await cr.confirmShipped()).toEqual([{ requestId: filed.result.requestId, outcome: "pass" }]);
  });

  it("stops paging when the server repeats a cursor", async () => {
    const { cr, client } = await setup();
    const calls = mockList(client, () => ({ requests: [], nextCursor: "same" }));
    expect((await cr.checkInbox()).incomplete).toBe(true);
    expect(calls()).toBe(2);
  });

  it("drops inbox statuses without a string id or a known status", async () => {
    const { cr, client } = await setup();
    const call = client.request.bind(client);
    client.request = (async (...args: Parameters<typeof call>) => {
      if ((args[0] as { method: string }).method === "changeRequests/list")
        return { requests: [{ requestId: 7, status: "shipped", updatedAt: "t" }, { requestId: "crq_odd", status: "exploded", updatedAt: "t" }] };
      return call(...args);
    }) as typeof call;
    expect((await cr.checkInbox()).updated).toEqual([]);
    expect(cr.entries()).toEqual([]);
  });

  it("does not retire a workaround for a fix only the original's requester gets", () => {
    const dup = (availability: "all" | "requester"): StatusObject => ({
      requestId: "crq_dup",
      status: "duplicate",
      updatedAt: "t",
      demand: 1,
      original: { status: "shipped", updatedAt: "t", resolution: { availability, workaroundObsolete: true } },
    });
    expect(workaroundObsolete(dup("all"))).toBe(true);
    expect(workaroundObsolete(dup("requester"))).toBe(false);
  });
});

describe("the duplicate check reads the inbox without clearing it (SEP 2026.12.13)", () => {
  it("finds an open request another session of the same principal filed, and leaves its update unread", async () => {
    const one = await setup();
    const filed = await one.cr.submit(gap);
    if (!filed.submitted) throw new Error("not filed");
    await one.service.transition(filed.result.requestId, { status: "needs_info", message: "Which customer field?" });
    const two = await setup({ service: one.service } as never);
    const outcome = await two.cr.submit({ ...gap, title: "Cannot filter invoices by customer", description: "Same gap, other words." });
    expect(outcome).toMatchObject({ submitted: false, reason: "possible_duplicate", matches: [{ requestId: filed.result.requestId, status: "needs_info" }] });
    expect(await one.service.pendingUpdates("user_a")).toBe(1);
    // With newProblem the caller decides it is a different gap, and it is filed.
    expect((await two.cr.submit({ ...gap, title: "Another gap" }, { newProblem: true })).submitted).toBe(true);
  });

  it("checks this ledger's own open requests without clearing their updates", async () => {
    const { cr, service } = await setup();
    const filed = await cr.submit(gap);
    if (!filed.submitted) throw new Error("not filed");
    await service.transition(filed.result.requestId, { status: "needs_info", message: "Which customer field?" });
    expect(await cr.submit({ ...gap, title: "Other words" })).toMatchObject({ reason: "possible_duplicate" });
    expect(await service.pendingUpdates("user_a")).toBe(1);
    // The ledger did not take the new status from the check either: the inbox still reports the question.
    const inbox = await cr.checkInbox();
    expect(inbox.updated.map((s) => [s.requestId, s.status])).toEqual([[filed.result.requestId, "needs_info"]]);
  });

  it("files as before for an anonymous caller, who has no inbox", async () => {
    const anon = { anonymous: true, getPrincipal: () => null };
    const one = await setup(anon);
    expect((await one.cr.submit(gap)).submitted).toBe(true);
    const two = await setup({ ...anon, service: one.service } as never);
    expect((await two.cr.submit({ ...gap, title: "Other words" })).submitted).toBe(true);
  });

  it("leaves an anonymous request's question for checkTickets() when a retry reads it by ticket", async () => {
    const { cr, service } = await setup({ anonymous: true, getPrincipal: () => null });
    const filed = await cr.submit(gap);
    if (!filed.submitted) throw new Error("not filed");
    await service.transition(filed.result.requestId, { status: "needs_info", message: "Which account?" });
    expect(await cr.submit(gap)).toMatchObject({ submitted: false, reason: "already_filed", status: "needs_info" });
    const check = await cr.checkTickets();
    expect(check.updated.map((u) => [u.requestId, u.status, u.message])).toEqual([[filed.result.requestId, "needs_info", "Which account?"]]);
  });

  it("stops asking an anonymous caller, and asks a signed-in one again an hour after its sign-in lapsed", async () => {
    let clock = Date.parse("2026-12-13T10:00:00Z");
    const now = () => new Date(clock);
    const spy = (cr: unknown, refuse: () => boolean) => {
      const lists: number[] = [];
      const target = cr as { call: (m: string, p: Record<string, unknown>) => Promise<Record<string, unknown>> };
      const real = target.call.bind(cr);
      target.call = async (method, params) => {
        if (method === "changeRequests/list") {
          lists.push(clock);
          if (refuse()) throw Object.assign(new Error("Sign in again."), { code: -32602, data: { reason: "unauthenticated" } });
        }
        return real(method, params);
      };
      return lists;
    };

    // Anonymous: refused once, never asked again, however long it waits.
    const anon = await setup({ anonymous: true, getPrincipal: () => null }, { now });
    const anonLists = spy(anon.cr, () => false);
    await anon.cr.submit(gap);
    await anon.cr.submit({ ...gap, title: "Second" });
    expect(anonLists).toHaveLength(1);
    clock += 2 * 60 * 60 * 1000;
    await anon.cr.submit({ ...gap, title: "Third" });
    expect(anonLists).toHaveLength(1);

    // Signed in: a read works, then the sign-in lapses.
    let lapsed = false;
    const signed = await setup({}, { now });
    const lists = spy(signed.cr, () => lapsed);
    await signed.cr.submit(gap);
    await signed.cr.submit({ ...gap, title: "Second", target: { type: "tool", name: "tool_second" } });
    lapsed = true;
    await signed.cr.submit({ ...gap, title: "Third", target: { type: "tool", name: "tool_third" } });
    const atLapse = lists.length;
    await signed.cr.submit({ ...gap, title: "Fourth", target: { type: "tool", name: "tool_fourth" } });
    expect(lists.length).toBe(atLapse);
    lapsed = false;
    clock += 61 * 60 * 1000;
    await signed.cr.submit({ ...gap, title: "Fifth", target: { type: "tool", name: "tool_fifth" } });
    expect(lists.length).toBe(atLapse + 1);
  });
});
