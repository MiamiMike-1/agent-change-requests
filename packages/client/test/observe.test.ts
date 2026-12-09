import { installChangeRequests, type ChangeRequestsOptions } from "@agent-change-requests/server/middleware";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ChangeRequestsClient, FileLedger, MemoryLedger, changeRequestsCapabilities, type ChangeRequestsClientOptions, type Ledger, type StatusObject } from "../src/index.js";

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

describe("onShipped, once per shipment (client 0.7.9)", () => {
  it("calls it once when two checks run at the same time", async () => {
    const { cr, service, shipped } = await setup();
    const id = await file(cr);
    await service.transition(id, shippedFix);
    await Promise.all([cr.checkInbox(), cr.checkInbox(), cr.get(id)]);
    expect(shipped).toEqual([id]);
  });

  it("calls it once across two processes sharing a file ledger", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "acr-observe-")), "ledger.json");
    const one = await setup({}, {}, new FileLedger(path));
    const id = await file(one.cr);
    await one.service.transition(id, shippedFix);
    const two = await setup({}, { service: one.service } as never, new FileLedger(path));
    await Promise.all([one.cr.checkInbox(), two.cr.get(id), one.cr.get(id)]);
    expect([...one.shipped, ...two.shipped]).toEqual([id]);
  });

  it("is called by an ordinary read, so a later check does not miss it", async () => {
    const { cr, service, shipped } = await setup();
    const id = await file(cr);
    await service.transition(id, shippedFix);
    await cr.list();
    expect(shipped).toEqual([id]);
    await cr.checkInbox();
    expect(shipped).toEqual([id]);
  });

  it("offers a shipment again when the callback failed, after reporting the others", async () => {
    let fail = true;
    const seen: string[] = [];
    const { cr, service } = await setup({
      onShipped: (s) => {
        if (fail && s.title === "Gap 1") throw new Error("host bug");
        seen.push(s.requestId);
      },
    });
    const first = await file(cr, 1);
    const second = await file(cr, 2);
    await service.transition(first, shippedFix);
    await service.transition(second, shippedFix);
    await expect(cr.checkInbox()).rejects.toThrow("host bug");
    expect(seen).toEqual([second]);
    fail = false;
    await cr.checkInbox();
    expect(seen).toEqual([second, first]);
    await cr.checkInbox();
    expect(seen).toEqual([second, first]);
  });

  it("never goes back to an open status from a delayed read", async () => {
    const { cr, service, client, ledger } = await setup();
    const id = await file(cr);
    await service.transition(id, shippedFix);
    await cr.get(id);
    const call = client.request.bind(client);
    client.request = (async (...args: Parameters<typeof call>) => {
      const answer = (await call(...args)) as StatusObject;
      if ((args[0] as { method: string }).method !== "changeRequests/get") return answer;
      return { ...answer, status: "building", updatedAt: "2000-01-01T00:00:00Z", resolution: undefined };
    }) as typeof call;
    await cr.get(id);
    expect(ledger.load().requests[id]!.status).toBe("shipped");
  });

  it("does not announce a shipment this ledger already knew was verified", async () => {
    const { cr, service, ledger, shipped } = await setup();
    const id = await file(cr);
    const data = ledger.load();
    data.requests[id]!.confirmed = "pass";
    ledger.save(data);
    await service.transition(id, shippedFix);
    await cr.checkInbox();
    expect(shipped).toEqual([]);
  });

  it("does not announce shipments a 0.7.8 ledger already marked", async () => {
    const { cr, service, ledger, shipped } = await setup();
    const id = await file(cr);
    await service.transition(id, shippedFix);
    const data = ledger.load();
    data.requests[id]!.workaroundObsolete = true;
    data.requests[id]!.status = "shipped";
    ledger.save(data);
    await cr.checkInbox();
    expect(shipped).toEqual([]);
  });
});

describe("inbox adoption (adoptFromInbox)", () => {
  it("is off by default", async () => {
    const one = await setup();
    const id = await file(one.cr);
    await one.service.transition(id, shippedFix);
    const two = await setup({}, { service: one.service } as never);
    await two.cr.checkInbox();
    expect(two.cr.entries()).toEqual([]);
    expect(two.shipped).toEqual([]);
  });

  it("adopts this project's open requests and reports their shipment once", async () => {
    const one = await setup();
    const mine = await file(one.cr, 1);
    const theirs = await file(one.cr, 2);
    const two = await setup({ adoptFromInbox: { belongsToProject: (_id, s) => s.title === "Gap 1" } }, { service: one.service } as never);
    await two.cr.checkInbox();
    expect(two.cr.entries().map((e) => e.requestId)).toEqual([mine]);
    await one.service.transition(mine, shippedFix);
    await one.service.transition(theirs, shippedFix);
    await two.cr.checkInbox();
    await two.cr.checkInbox();
    expect(two.shipped).toEqual([mine]);
  });

  it("adopts at most maxPerCheck per check and maxAdopted in all, and skips confirmed requests", async () => {
    const one = await setup({ dailyCap: 0 });
    const ids: string[] = [];
    for (const n of [1, 2, 3, 4]) ids.push(await file(one.cr, n));
    await one.service.transition(ids[3]!, shippedFix);
    await one.cr.confirm({ requestId: ids[3]!, outcome: "pass", evidence: "replay" });
    const two = await setup({ adoptFromInbox: { maxPerCheck: 1, maxAdopted: 2 } }, { service: one.service } as never);
    await two.cr.checkInbox();
    expect(two.cr.entries()).toHaveLength(1);
    await two.cr.checkInbox();
    await two.cr.checkInbox();
    expect(two.cr.entries()).toHaveLength(2);
    expect(two.cr.entries().map((e) => e.requestId)).not.toContain(ids[3]);
  });

  it("counts a replay of an adopted request as this client's submission once", async () => {
    const one = await setup();
    const filed = await one.cr.submit({ ...gap(1), idempotencyKey: "key-a" });
    if (!filed.submitted) throw new Error("not filed");
    const two = await setup({ adoptFromInbox: true }, { service: one.service } as never);
    await two.cr.checkInbox();
    await two.cr.submit({ ...gap(1), idempotencyKey: "key-a" });
    await two.cr.submit({ ...gap(1), idempotencyKey: "key-a" });
    expect(Object.values(two.ledger.load().submissions)).toEqual([1]);
    expect(two.ledger.load().requests[filed.result.requestId]).toMatchObject({ adopted: false, workaround: "Workaround 1" });
  });

  it("reads an anonymous shipment again when its callback failed", async () => {
    let fail = true;
    const seen: string[] = [];
    const { cr, service } = await setup(
      {
        onShipped: (s) => {
          if (fail) throw new Error("host bug");
          seen.push(s.requestId);
        },
      },
      { anonymous: true, getPrincipal: () => null },
    );
    const id = await file(cr);
    await service.transition(id, shippedFix);
    await expect(cr.checkTickets()).rejects.toThrow("host bug");
    fail = false;
    await cr.checkTickets();
    expect(seen).toEqual([id]);
    await cr.checkTickets();
    expect(seen).toEqual([id]);
  });
});
