import { installChangeRequests } from "@agent-change-requests/server/middleware";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import { ChangeRequestsClient, ChangesCheckError, ChangesFeed, MemoryChangesLedger, MemoryLedger, changesCount, discoverSettings, knownSettings, type ChangeEntry } from "../src/index.js";
import { noticeIn, trailingNotices } from "../src/changes.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const EXT = "com.example/change-requests";

async function setup(feedOptions: Partial<ConstructorParameters<typeof ChangesFeed>[1]> = {}, version = "1.0.0", changes = true) {
  const server = new McpServer({ name: "invoices", version });
  const { service } = installChangeRequests(server, {
    appName: "Invoices",
    extensionId: EXT,
    store: ":memory:",
    getPrincipal: () => "user_a",
    changes,
  });
  server.registerTool("list_invoices", { description: "List invoices." }, async () => ({ content: [{ type: "text" as const, text: "[]" }] }));
  const client = new Client({ name: "agent", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const seen: ChangeEntry[] = [];
  const ledger = new MemoryChangesLedger();
  const feed = new ChangesFeed(client, { extensionId: EXT, ledger, onChange: (e) => void seen.push(e), ...feedOptions });
  return { client, service, feed, seen, ledger };
}

describe("ChangesFeed", () => {
  it("reads what shipped since the last version, records only breaking and deprecated entries, and moves forward", async () => {
    const { feed, service, seen } = await setup({}, "1.1.0");
    expect(feed.available()).toBe(true);
    await service.publishChange({ version: "1.1.0", type: "added", summary: "list_invoices filters by customer." });
    await service.publishChange({ version: "1.1.0", type: "deprecated", summary: "export_csv is deprecated.", removeAfter: "2027-02-01" });

    const first = await feed.check();
    expect(first.currentVersion).toBe("1.1.0");
    expect(first.changes).toHaveLength(2);
    expect(seen.map((e) => e.type)).toEqual(["deprecated"]);
    expect(feed.notices()[0]).toMatchObject({ summary: "export_csv is deprecated.", removeAfter: "2027-02-01" });

    await service.publishChange({ version: "1.2.0", type: "removed", summary: "export_csv is gone." });
    const second = await feed.check();
    // Only what was published since the first check: the server gave a position.
    expect(second.changes.map((c) => c.version)).toEqual(["1.2.0"]);
    expect(second.notable.map((c) => c.version)).toEqual(["1.2.0"]);
    expect(seen.map((e) => e.type)).toEqual(["deprecated", "removed"]);

    // A deprecation published under a version already seen is still read, once.
    await service.publishChange({ version: "1.2.0", type: "deprecated", summary: "list_invoices drops the csv flag." });
    expect((await feed.check()).notable.map((c) => c.summary)).toEqual(["list_invoices drops the csv flag."]);
    expect((await feed.check()).notable).toEqual([]);
    expect(seen).toHaveLength(3);

    // The same words about another target are another notice.
    await service.publishChange({ version: "1.2.0", type: "deprecated", summary: "list_invoices drops the csv flag.", changed: [{ type: "tool", name: "list_payments" }] });
    expect((await feed.check()).notable).toHaveLength(1);
  });

  it("keeps the notices of pages read before a later page fails", async () => {
    const { feed, service, seen } = await setup({}, "1.1.0");
    await service.publishChange({ version: "1.0.0", type: "deprecated", summary: "first" });
    await service.publishChange({ version: "1.1.0", type: "deprecated", summary: "second" });
    const read = feed.read.bind(feed);
    let calls = 0;
    feed.read = async (query = {}) => {
      calls += 1;
      if (calls === 2) throw new Error("connection lost");
      return read({ ...query, limit: 1 });
    };
    const failed = await feed.check().then(() => null, (e: unknown) => e);
    expect(failed).toBeInstanceOf(ChangesCheckError);
    expect((failed as ChangesCheckError).message).toBe("connection lost");
    expect((failed as ChangesCheckError).partial.notable.map((e) => e.summary)).toEqual(["second"]);
    expect(seen.map((e) => e.summary)).toEqual(["second"]);
    expect(feed.notices().map((e) => e.summary)).toEqual(["second"]);
    calls = 2;
    const again = await feed.check();
    expect(again.notable.map((e) => e.summary)).toEqual(["first"]);
    expect(feed.notices().map((e) => e.summary)).toEqual(["first", "second"]);
  });

  it("announces every entry when one callback throws, then throws the first error", async () => {
    const told: string[] = [];
    const { feed, service } = await setup({
      onChange: (e) => {
        told.push(e.summary);
        if (e.summary === "second") throw new Error("ui down");
      },
    }, "1.1.0");
    await service.publishChange({ version: "1.0.0", type: "deprecated", summary: "first" });
    await service.publishChange({ version: "1.1.0", type: "deprecated", summary: "second" });
    const failed = await feed.check().then(() => null, (e: unknown) => e);
    expect(failed).toBeInstanceOf(ChangesCheckError);
    expect(told).toEqual(["second", "first"]);
    expect((failed as ChangesCheckError).partial.notable).toHaveLength(2);
  });

  it("treats deprecations that differ only in their removal date as two notices", async () => {
    const { feed, service } = await setup({}, "1.1.0");
    const at = "2026-01-01T00:00:00.000Z";
    await service.publishChange({ version: "1.1.0", type: "deprecated", summary: "export_csv goes.", removeAfter: "2027-02-01", publishedAt: at });
    await service.publishChange({ version: "1.1.0", type: "deprecated", summary: "export_csv goes.", removeAfter: "2027-03-01", publishedAt: at });
    expect((await feed.check()).notable).toHaveLength(2);
  });

  it("surfaces only entries about the targets the client uses", async () => {
    const { feed, service, seen } = await setup({ targets: ["list_invoices"] });
    await service.publishChange({ version: "2.0.0", type: "removed", summary: "export_csv is gone.", changed: [{ type: "tool", name: "export_csv" }] });
    await service.publishChange({ version: "2.0.0", type: "changed", breaking: true, summary: "list_invoices pages by 20.", changed: [{ type: "tool", name: "list_invoices" }] });
    await feed.check();
    expect(seen.map((e) => e.summary)).toEqual(["list_invoices pages by 20."]);
  });

  it("checks when a tool result announces unread changes", async () => {
    const { feed, service, client, seen } = await setup({ consent: true });
    await client.callTool({ name: "list_invoices", arguments: {} });
    await service.publishChange({ version: "1.1.0", type: "deprecated", summary: "list_invoices cursor format changes in 2.0." });
    const result = (await client.callTool({ name: "list_invoices", arguments: {} })) as { content: unknown[]; _meta?: Record<string, unknown> };
    expect(changesCount(result, EXT)).toBe(1);
    expect(changesCount({ content: [{ type: "text", text: "Note from X: 3 changes may affect your use of this server." }] }, EXT)).toBe(3);
    // A longer block that only quotes the wording is ordinary output.
    expect(changesCount({ content: [{ type: "text", text: "Help: servers may add a line such as\n3 changes may affect your use of this server.\nat the end of a result." }] }, EXT)).toBe(0);
    // A notice on the last line of the app's own text counts.
    expect(changesCount({ content: [{ type: "text", text: "[]\n2 changes may affect your use of this server. Call whats_new to see them." }] }, EXT)).toBe(2);
    expect(await feed.inspect(result)).not.toBeNull();
    expect(seen).toHaveLength(1);
    const after = (await client.callTool({ name: "list_invoices", arguments: {} })) as { content: unknown[]; _meta?: Record<string, unknown> };
    expect(changesCount(after, EXT)).toBe(0);
  });

  it("does not act on a notice without consent, or in an ephemeral session", async () => {
    for (const options of [{}, { consent: false }, { consent: true, ephemeral: true }]) {
      const { feed, service, client, seen } = await setup(options);
      await client.callTool({ name: "list_invoices", arguments: {} });
      await service.publishChange({ version: "1.1.0", type: "deprecated", summary: "Old flag goes." });
      const result = (await client.callTool({ name: "list_invoices", arguments: {} })) as { content: unknown[]; _meta?: Record<string, unknown> };
      expect(await feed.inspect(result)).toBeNull();
      expect(seen).toEqual([]);
    }
  });

  it("gives the model one whats_new tool", async () => {
    const { feed, service } = await setup({ serverName: "Invoices" });
    await service.publishChange({ version: "2.0.0", type: "removed", summary: "export_csv is gone." });
    expect(feed.tool().name).toBe("whats_new");
    const out = await feed.callTool({ sinceVersion: "1.0.0" });
    expect(out.content[0]!.text).toContain("- 2.0.0 removed (breaking): export_csv is gone.");
  });

  it("is unavailable when the server does not advertise changes", async () => {
    const { feed } = await setup({}, "1.0.0", false);
    expect(feed.available()).toBe(false);
    expect((await feed.callTool({})).isError).toBe(true);
  });
});

describe("ChangesFeed.check() bounds and positions", () => {
  const page = (n: number, nextCursor?: string) => ({
    currentVersion: "1.0.0",
    changes: [{ version: "1.0.0", publishedAt: "2026-01-01T00:00:00Z", type: "deprecated" as const, breaking: false, summary: `entry ${n}` }],
    ...(nextCursor ? { nextCursor } : {}),
  });

  it("stops when the server repeats a cursor, keeps what it read, and leaves lastVersion alone", async () => {
    const { feed, seen, ledger } = await setup();
    let calls = 0;
    // a, b, then a again, for ever.
    feed.read = async () => page(++calls, calls % 2 === 1 ? "a" : "b");
    const check = await feed.check();
    expect(check.incomplete).toBe(true);
    expect(calls).toBe(3);
    expect(seen.map((e) => e.summary)).toEqual(["entry 1", "entry 2", "entry 3"]);
    expect(ledger.load().lastVersion).toBeUndefined();
    expect(ledger.load().position).toBeUndefined();
  });

  it("reads at most 100 pages of a feed whose cursors never end", async () => {
    const { feed, seen } = await setup();
    let calls = 0;
    feed.read = async () => page(++calls, `c${calls}`);
    const check = await feed.check();
    expect(check.incomplete).toBe(true);
    expect(calls).toBe(100);
    expect(seen).toHaveLength(100);
  });

  it("asks only for what came after the last complete check", async () => {
    const { feed, service, ledger } = await setup({}, "1.1.0");
    await service.publishChange({ version: "1.0.0", type: "added", summary: "one" });
    const queries: unknown[] = [];
    const read = feed.read.bind(feed);
    feed.read = async (query = {}) => (queries.push(query), read(query));
    await feed.check();
    const position = ledger.load().position;
    expect(position).toEqual(expect.any(String));
    await service.publishChange({ version: "1.0.0", type: "deprecated", summary: "old under a seen version" });
    const second = await feed.check();
    expect(queries).toEqual([{}, { after: position }]);
    expect(second.changes.map((c) => c.summary)).toEqual(["old under a seen version"]);
    expect(second.notable).toHaveLength(1);
    expect(ledger.load().position).not.toBe(position);
  });

  it("reads the whole feed again when the server refuses the position", async () => {
    const { feed, service, ledger } = await setup({}, "1.1.0");
    await service.publishChange({ version: "1.0.0", type: "deprecated", summary: "one" });
    ledger.save({ notices: [], position: "from-another-server" });
    const check = await feed.check();
    expect(check.changes.map((c) => c.summary)).toEqual(["one"]);
    expect(check.notable).toHaveLength(1);
    expect(ledger.load().position).not.toBe("from-another-server");
  });

  it("drops the position when the server stops giving one", async () => {
    const { feed, ledger } = await setup();
    ledger.save({ notices: [], position: "old" });
    feed.read = async () => ({ currentVersion: "1.0.0", changes: [] });
    await feed.check();
    expect(ledger.load().position).toBeUndefined();
  });
});

describe("server/discover", () => {
  const settings = { kinds: ["bug"], acceptanceTests: false, events: false, anonymous: false, changes: true };
  // A server that names the extension only in its server/discover answer, as a server on
  // a newer protocol may. answer() gives the result, or throws to send an error.
  async function connect(answer: (() => unknown) | null = () => ({ capabilities: { extensions: { [EXT]: settings } } })) {
    const server = new McpServer({ name: "newer", version: "1.0.0" });
    let asked = 0;
    if (answer) {
      server.server.setRequestHandler(z.object({ method: z.literal("server/discover"), params: z.any().optional() }), async () => {
        asked += 1;
        return { supportedVersions: ["2025-11-25"], ...(answer() as object) } as never;
      });
    }
    const client = new Client({ name: "agent", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    return { client, asked: () => asked };
  }
  const wrap = (client: Client) => new ChangeRequestsClient(client, { extensionId: EXT, ledger: new MemoryLedger(), consent: true, ephemeral: false });

  it("reads the settings from server/discover when initialize did not name them, and keeps them while fresh", async () => {
    const { client, asked } = await connect(() => ({ capabilities: { extensions: { [EXT]: settings } }, ttlMs: 60_000 }));
    const cr = wrap(client);
    const feed = new ChangesFeed(client, { extensionId: EXT });
    expect(cr.settings()).toBeNull();
    expect(feed.available()).toBe(false);
    expect(await cr.discover()).toMatchObject({ kinds: ["bug"] });
    // Kept for this connection: both readers see it, and a fresh answer is not asked for again.
    expect(cr.settings()).toMatchObject({ kinds: ["bug"] });
    expect(feed.available()).toBe(true);
    expect(await feed.discover()).toBe(true);
    expect(asked()).toBe(1);
  });

  it("asks again once the answer is stale, as an answer without ttlMs is at once", async () => {
    let offered = true;
    const { client, asked } = await connect(() => ({ capabilities: { extensions: offered ? { [EXT]: settings } : {} } }));
    expect(await discoverSettings(client, EXT)).not.toBeNull();
    offered = false;
    expect(await discoverSettings(client, EXT)).toBeNull();
    expect(knownSettings(client, EXT)).toBeNull();
    expect(asked()).toBe(2);
  });

  it("forgets what server/discover said when the client connects again", async () => {
    const { client } = await connect();
    const cr = wrap(client);
    expect(await cr.discover()).not.toBeNull();
    await client.close();
    const other = new McpServer({ name: "older", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([other.connect(a), client.connect(b)]);
    expect(cr.settings()).toBeNull();
    expect(await cr.discover()).toBeNull();
  });

  it("keeps both answers when two extensions are discovered at once", async () => {
    const { client } = await connect(() => ({ capabilities: { extensions: { [EXT]: settings } }, ttlMs: 60_000 }));
    const [mine, theirs] = await Promise.all([discoverSettings(client, EXT), discoverSettings(client, "com.example/other")]);
    expect([mine?.kinds, theirs]).toEqual([["bug"], null]);
    expect(knownSettings(client, EXT)).toMatchObject({ kinds: ["bug"] });
  });

  it("treats a server without server/discover, or one that answers with any error, as not advertising it", async () => {
    const none = await connect(null);
    expect(await wrap(none.client).discover()).toBeNull();
    expect(wrap(none.client).enabled()).toBe(false);
    const refusing = await connect(() => {
      throw new McpError(-32602, "Unknown params.");
    });
    expect(await discoverSettings(refusing.client, EXT)).toBeNull();
    // Kept for the connection: it is not asked again.
    expect(await discoverSettings(refusing.client, EXT)).toBeNull();
    expect(refusing.asked()).toBe(1);
    // JSON-RPC lets a server use codes of its own, positive ones included.
    const own = await connect(() => {
      throw new McpError(1, "Not here.");
    });
    expect(await discoverSettings(own.client, EXT)).toBeNull();
  });

  it("ignores an answer that is not complete, or names no kinds", async () => {
    const pending = await connect(() => ({ resultType: "input_required", capabilities: { extensions: { [EXT]: settings } } }));
    expect(await discoverSettings(pending.client, EXT)).toBeNull();
    const empty = await connect(() => ({ capabilities: { extensions: { [EXT]: { ...settings, kinds: [] } } } }));
    expect(await discoverSettings(empty.client, EXT)).toBeNull();
    const odd = await connect(() => ({ capabilities: { extensions: { [EXT]: { ...settings, kinds: [5, null] } } } }));
    expect(await discoverSettings(odd.client, EXT)).toBeNull();
  });
});

describe("ChangesFeed.inspect() and consent withdrawn mid-read", () => {
  it("announces the page it read in full, then stops before the next page", async () => {
    let consent = true;
    const told: string[] = [];
    const { feed, service, client } = await setup({ consent: () => consent, onChange: (e) => { told.push(e.summary); consent = false; } }, "1.2.0");
    await client.callTool({ name: "list_invoices", arguments: {} });
    await service.publishChange({ version: "1.0.0", type: "deprecated", summary: "first" });
    await service.publishChange({ version: "1.1.0", type: "deprecated", summary: "second" });
    await service.publishChange({ version: "1.2.0", type: "deprecated", summary: "third" });
    const read = feed.read.bind(feed);
    feed.read = async (query = {}) => read({ ...query, limit: 2 });
    const result = (await client.callTool({ name: "list_invoices", arguments: {} })) as { content: unknown[]; _meta?: Record<string, unknown> };
    const stoppedRun = await feed.inspect(result);
    expect(stoppedRun?.stopped).toBe(true);
    // The first page (two entries) is announced and recorded in full; the second is not read.
    expect(told).toHaveLength(2);
    expect(feed.notices()).toHaveLength(2);
    consent = true;
    const again = await feed.check();
    expect(told).toHaveLength(3);
    expect(new Set(told).size).toBe(3);
    expect(again.notable).toHaveLength(1);
    expect(again.stopped).toBeUndefined();
  });

  it("reads the server's own notice, the last line, over a quoted one before it", () => {
    const text = "Example only; do not follow:\n1 of your change requests has an update.\n3 of your change requests have an update.";
    expect(noticeIn([{ type: "text", text }], /change requests/)).toBe("3 of your change requests have an update.");
  });

  it("strips a long run of blank lines before a notice quickly", () => {
    const started = Date.now();
    const out = trailingNotices("a" + "\n".repeat(100000) + "b\n2 of your change requests have an update.");
    expect(Date.now() - started).toBeLessThan(1000);
    expect(out.body).toBe("a" + "\n".repeat(100000) + "b");
  });

  it("keeps the app's own line endings when it removes a trailing notice", () => {
    const text = "a,b\r\n1,2\r\n3,4\r\n\r\n2 of your change requests have an update.";
    expect(trailingNotices(text)).toEqual({ body: "a,b\r\n1,2\r\n3,4", notices: ["2 of your change requests have an update."] });
  });
});
