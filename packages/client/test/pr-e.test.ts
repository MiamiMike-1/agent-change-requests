import { installChangeRequests, type ChangeRequestsOptions } from "@agent-change-requests/server/middleware";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { mkdtempSync } from "node:fs";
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


describe("the duplicate check reads the inbox (client 0.8.0)", () => {
  it("points out an open request another session filed for the same target", async () => {
    const one = await setup();
    const id = await file(one.cr);
    const two = await setup({ inboxDuplicateCheck: true }, { service: one.service } as never);
    const outcome = await two.cr.submit({ ...gap(1), title: "Other words" });
    expect(outcome).toMatchObject({ submitted: false, reason: "possible_duplicate", matches: [{ requestId: id }] });
    expect((await two.cr.submit({ ...gap(1), title: "Other words" }, { newProblem: true })).submitted).toBe(true);
  });

  it("matches on the title too, ignores finished requests, and can be turned off", async () => {
    const one = await setup({ dailyCap: 0 });
    const open = await file(one.cr, 1);
    const gone = await file(one.cr, 2);
    await one.cr.withdraw(gone);
    const two = await setup({ dailyCap: 0, inboxDuplicateCheck: true }, { service: one.service } as never);
    expect(await two.cr.submit({ ...gap(1), target: undefined })).toMatchObject({ reason: "possible_duplicate", matches: [{ requestId: open }] });
    expect((await two.cr.submit(gap(2))).submitted).toBe(true);
    const three = await setup({}, { service: one.service } as never);
    expect((await three.cr.submit(gap(1))).submitted).toBe(true);
  });

  it("keeps the changes its inbox read found for the next checkInbox", async () => {
    let clock = Date.now();
    const one = await setup({ dailyCap: 0, inboxDuplicateCheck: true, now: () => new Date(clock) });
    const id = await file(one.cr, 1);
    await one.service.transition(id, { status: "needs_info", message: "Which customer field?" });
    // Past the cached read, so this submission reads the inbox again.
    clock += 6 * 60_000;
    await one.cr.submit(gap(2));
    expect(one.ledger.load().requests[id]!.status).toBe("needs_info");
    const check = await one.cr.checkInbox();
    expect(check.updated.map((s) => s.requestId)).toContain(id);
  });

  it("files as before when the caller has no inbox", async () => {
    const anon = { anonymous: true, getPrincipal: () => null };
    const one = await setup({}, anon);
    await file(one.cr);
    const two = await setup({ inboxDuplicateCheck: true }, { ...anon, service: one.service } as never);
    expect((await two.cr.submit(gap(1))).submitted).toBe(true);
  });
});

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
