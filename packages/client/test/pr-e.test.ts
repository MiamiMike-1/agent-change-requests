import { installChangeRequests, type ChangeRequestsOptions } from "@agent-change-requests/server/middleware";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ChangeRequestsClient, FileLedger, LedgerError, LedgerLockTimeout, MemoryLedger, changeRequestsCapabilities, type ChangeRequestsClientOptions, type Ledger, type StatusObject } from "../src/index.js";

const EXT = "com.example/change-requests";
const shippedFix = { status: "shipped" as const, resolution: { availability: "all" as const, workaroundObsolete: true } };

async function setup(clientOptions: Partial<ChangeRequestsClientOptions> = {}, serverOptions: Partial<ChangeRequestsOptions> = {}, ledger: Ledger = new MemoryLedger()) {
  const server = new McpServer({ name: "invoices", version: "1.0.0" });
  const { service } = installChangeRequests(server, { appName: "Invoices", extensionId: EXT, store: ":memory:", getPrincipal: () => "user_a", ...serverOptions });
  const client = new Client({ name: "agent", version: "1.0.0" }, { capabilities: changeRequestsCapabilities(EXT, { consent: true, ephemeral: false }) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const shipped: string[] = [];
  const cr = new ChangeRequestsClient(client, {
    extensionId: EXT,
    ledger,
    consent: true,
    ephemeral: false,
    onShipped: (s) => void shipped.push(s.requestId),
    ...clientOptions,
  });
  return { service, client, cr, shipped, ledger };
}

const gap = (n = 1) => ({
  kind: "missing_capability" as const,
  title: `Gap ${n}`,
  description: `Gap number ${n}.`,
  target: { type: "tool" as const, name: `tool_${n}` },
  context: { workaround: `Workaround ${n}` },
});

async function file(cr: ChangeRequestsClient, n = 1): Promise<string> {
  const filed = await cr.submit(gap(n));
  if (!filed.submitted) throw new Error("not filed");
  return filed.result.requestId;
}


describe("salted target digest (client 0.8.0)", () => {
  it("keys the digest with a salt kept in the ledger, and still matches a plain digest from before", async () => {
    const { cr, ledger } = await setup();
    const id = await file(cr);
    const data = ledger.load();
    expect(data.salt).toMatch(/^[0-9a-f]{32}$/);
    const plain = createHash("sha256").update(["tool", "tool_1", ""].join("\n")).digest("hex").slice(0, 32);
    expect(data.requests[id]!.targetKey).not.toBe(plain);
    // A 0.7.x entry, with the plain digest and no stored target.
    Object.assign(data.requests[id]!, { targetKey: plain, target: undefined, fingerprint: "old" });
    ledger.save(data);
    expect(await cr.submit({ ...gap(1), title: "Other words" })).toMatchObject({ reason: "possible_duplicate" });
  });

  it("still finds an exact retry filed by client 0.9.x, whose fingerprint joined the target with a slash", async () => {
    const { cr, ledger } = await setup();
    const id = await file(cr);
    const data = ledger.load();
    const g = gap(1);
    const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
    const old = createHash("sha256")
      .update([g.kind, norm(g.title), norm(g.description), ["tool", "tool_1", ""].join("/")].join("\n"))
      .digest("hex")
      .slice(0, 32);
    Object.assign(data.requests[id]!, { fingerprint: old });
    ledger.save(data);
    expect(await cr.submit(gap(1), { newProblem: true })).toMatchObject({ submitted: false, reason: "already_filed", requestId: id });
  });

  it("finds a 0.9.x exact retry about a tool whose name holds a slash", async () => {
    const { cr, ledger } = await setup();
    const g = { ...gap(1), target: { type: "tool" as const, name: "fs/read" } };
    const filed = await cr.submit(g);
    if (!filed.submitted) throw new Error("not filed");
    const data = ledger.load();
    const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
    const old = createHash("sha256")
      .update([g.kind, norm(g.title), norm(g.description), ["tool", "fs/read", ""].join("/")].join("\n"))
      .digest("hex")
      .slice(0, 32);
    Object.assign(data.requests[filed.result.requestId]!, { fingerprint: old });
    ledger.save(data);
    expect(await cr.submit(g, { newProblem: true })).toMatchObject({ submitted: false, reason: "already_filed" });
  });

  it("uses the plain digest when the ledger does not keep the salt, so matching still works", async () => {
    class KnownFieldsOnly extends MemoryLedger {
      override save(data: ReturnType<MemoryLedger["load"]>): void {
        super.save({ requests: data.requests, submissions: data.submissions });
      }
    }
    const ledger = new KnownFieldsOnly();
    const { cr } = await setup({}, {}, ledger);
    const id = await file(cr);
    const plain = createHash("sha256").update(["tool", "tool_1", ""].join("\n")).digest("hex").slice(0, 32);
    expect(ledger.load().requests[id]!.targetKey).toBe(plain);
  });

  it("treats a salt that is not a non-empty string as none, without setting the file aside", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "acr-salt-")), "ledger.json");
    writeFileSync(path, JSON.stringify({ requests: { crq_1: { requestId: "crq_1", title: "t", status: "received", submittedAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" } }, submissions: {}, salt: null }));
    const data = new FileLedger(path).load();
    expect(Object.keys(data.requests)).toEqual(["crq_1"]);
    expect(data.salt).toBeUndefined();
  });

  it("keeps the first salt when two file ledgers race", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "acr-salt-")), "ledger.json");
    const one = await setup({ dailyCap: 0 }, {}, new FileLedger(path));
    const two = await setup({ dailyCap: 0 }, { service: one.service } as never, new FileLedger(path));
    await Promise.all([file(one.cr, 1), file(two.cr, 2)]);
    const salt = new FileLedger(path).load().salt;
    expect(salt).toBeDefined();
    await file(one.cr, 3);
    expect(new FileLedger(path).load().salt).toBe(salt);
  });
});
