import { installChangeRequests, type ChangeRequestsOptions } from "@agent-change-requests/server/middleware";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

  it("still offers a failed shipment again after a verdict arrives", async () => {
    let fail = true;
    const seen: string[] = [];
    const { cr, service } = await setup({
      onShipped: (s) => {
        if (fail) throw new Error("host bug");
        seen.push(s.requestId);
      },
    });
    const id = await file(cr);
    await service.transition(id, shippedFix);
    await expect(cr.checkInbox()).rejects.toThrow("host bug");
    fail = false;
    await cr.confirm({ requestId: id, outcome: "pass", evidence: "observed" });
    await cr.checkInbox();
    expect(seen).toEqual([id]);
  });

  it("reports once per process when the ledger can be read but not written", async () => {
    class ReadOnly extends MemoryLedger {
      locked = false;
      override save(data: Parameters<MemoryLedger["save"]>[0]): void {
        if (this.locked) throw new Error("read-only");
        super.save(data);
      }
    }
    const ledger = new ReadOnly();
    const errors: Error[] = [];
    const { cr, service, shipped } = await setup({ onLedgerError: (e) => void errors.push(e) }, {}, ledger);
    const id = await file(cr);
    await service.transition(id, shippedFix);
    ledger.locked = true;
    await cr.checkInbox();
    await cr.get(id);
    expect(shipped).toEqual([id]);
    expect(errors.length).toBeGreaterThan(0);
  });

  it("does not report a shipment again once a read-only ledger can be written, or twice from concurrent reads", async () => {
    class Flaky extends MemoryLedger {
      locked = false;
      override save(data: Parameters<MemoryLedger["save"]>[0]): void {
        if (this.locked) throw new Error("read-only");
        super.save(data);
      }
    }
    const ledger = new Flaky();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const seen: string[] = [];
    const { cr, service } = await setup({ onShipped: async (s) => void (await gate, seen.push(s.requestId)), onLedgerError: () => undefined }, {}, ledger);
    const id = await file(cr);
    await service.transition(id, shippedFix);
    ledger.locked = true;
    const reads = Promise.all([cr.get(id), cr.get(id)]);
    await new Promise((r) => setTimeout(r, 10));
    release();
    await reads;
    expect(seen).toEqual([id]);
    ledger.locked = false;
    await cr.get(id);
    expect(seen).toEqual([id]);
    expect(ledger.load().requests[id]!.shipReported).toBe(true);
  });

  it("offers a shipment again when a read-only report fails after a writable read deferred to it", async () => {
    class Flaky extends MemoryLedger {
      locked = false;
      override save(data: Parameters<MemoryLedger["save"]>[0]): void {
        if (this.locked) throw new Error("read-only");
        super.save(data);
      }
    }
    const ledger = new Flaky();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    let clock = Date.now();
    const seen: string[] = [];
    const { cr, service } = await setup(
      {
        onShipped: async (s) => {
          if (++calls === 1) {
            await gate;
            throw new Error("host bug");
          }
          seen.push(s.requestId);
        },
        onLedgerError: () => undefined,
        now: () => new Date(clock),
      },
      {},
      ledger,
    );
    const id = await file(cr);
    await service.transition(id, shippedFix);
    ledger.locked = true;
    const first = cr.get(id);
    await new Promise((r) => setTimeout(r, 10));
    ledger.locked = false;
    await cr.get(id);
    release();
    await first;
    // The failed report released the claim the deferring read stored, so the next read offers it again.
    await cr.get(id);
    expect(seen).toEqual([id]);
    clock += 11 * 60_000;
    await cr.get(id);
    expect(seen).toEqual([id]);
  });

  it("records a report made while the ledger could not be written, so a new client does not repeat it", async () => {
    class Flaky extends MemoryLedger {
      locked = false;
      override save(data: Parameters<MemoryLedger["save"]>[0]): void {
        if (this.locked) throw new Error("read-only");
        super.save(data);
      }
    }
    const ledger = new Flaky();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const seen: string[] = [];
    const one = await setup({ onShipped: async (s) => void (await gate, seen.push(s.requestId)), onLedgerError: () => undefined }, {}, ledger);
    const id = await file(one.cr);
    await one.service.transition(id, shippedFix);
    ledger.locked = true;
    const read = one.cr.get(id);
    await new Promise((r) => setTimeout(r, 10));
    ledger.locked = false;
    release();
    await read;
    expect(ledger.load().requests[id]!.shipReported).toBe(true);
    const two = await setup({}, { service: one.service } as never, ledger);
    await two.cr.get(id);
    expect([...seen, ...two.shipped]).toEqual([id]);
  });

  it("lets a local claim lapse when its callback never settles", async () => {
    class ReadOnly extends MemoryLedger {
      locked = false;
      override save(data: Parameters<MemoryLedger["save"]>[0]): void {
        if (this.locked) throw new Error("read-only");
        super.save(data);
      }
    }
    const ledger = new ReadOnly();
    let clock = Date.now();
    let calls = 0;
    const { cr, service } = await setup(
      { onShipped: () => (++calls === 1 ? new Promise<void>(() => undefined) : undefined), onLedgerError: () => undefined, now: () => new Date(clock) },
      {},
      ledger,
    );
    const id = await file(cr);
    await service.transition(id, shippedFix);
    ledger.locked = true;
    void cr.get(id);
    await new Promise((r) => setTimeout(r, 10));
    await cr.get(id);
    expect(calls).toBe(1);
    clock += 11 * 60_000;
    await cr.get(id);
    expect(calls).toBe(2);
  });

  it("works with a custom ledger whose load() returns its own object", async () => {
    class Shared extends MemoryLedger {
      private store = super.load();
      override load() {
        return this.store;
      }
      override save(data: ReturnType<MemoryLedger["load"]>) {
        this.store = data;
      }
      update<T>(fn: (data: ReturnType<MemoryLedger["load"]>) => T): T {
        return fn(this.store);
      }
    }
    const { cr, service, shipped } = await setup({}, {}, new Shared());
    const id = await file(cr);
    await service.transition(id, shippedFix);
    await cr.get(id);
    expect(shipped).toEqual([id]);
  });

  it("leaves a shipment to the session holding the lock instead of reporting it from a stale read", async () => {
    class Busy extends MemoryLedger {
      busy = false;
      update<T>(fn: (data: ReturnType<MemoryLedger["load"]>) => T): T {
        if (this.busy) throw new LedgerError("ledger.json", new LedgerLockTimeout());
        const data = this.load();
        const out = fn(data);
        this.save(data);
        return out;
      }
    }
    const ledger = new Busy();
    const { cr, service, shipped } = await setup({ onLedgerError: () => undefined }, {}, ledger);
    const id = await file(cr);
    await service.transition(id, shippedFix);
    ledger.busy = true;
    await cr.get(id);
    expect(shipped).toEqual([]);
    ledger.busy = false;
    await cr.get(id);
    expect(shipped).toEqual([id]);
  });

  it("does not report again from a writable read while a read-only one is still reporting", async () => {
    class Flaky extends MemoryLedger {
      locked = false;
      override save(data: Parameters<MemoryLedger["save"]>[0]): void {
        if (this.locked) throw new Error("read-only");
        super.save(data);
      }
    }
    const ledger = new Flaky();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const seen: string[] = [];
    const { cr, service } = await setup({ onShipped: async (s) => void (await gate, seen.push(s.requestId)), onLedgerError: () => undefined }, {}, ledger);
    const id = await file(cr);
    await service.transition(id, shippedFix);
    ledger.locked = true;
    const first = cr.get(id);
    await new Promise((r) => setTimeout(r, 10));
    ledger.locked = false;
    const second = cr.get(id);
    await new Promise((r) => setTimeout(r, 10));
    release();
    await Promise.all([first, second]);
    await cr.get(id);
    expect(seen).toEqual([id]);
  });

  it("leaves a report another session owes for a session without onShipped", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "acr-observe-")), "ledger.json");
    let fail = true;
    const seen: string[] = [];
    const one = await setup(
      {
        onShipped: (s) => {
          if (fail) throw new Error("host bug");
          seen.push(s.requestId);
        },
      },
      {},
      new FileLedger(path),
    );
    const id = await file(one.cr);
    await one.service.transition(id, shippedFix);
    await expect(one.cr.checkInbox()).rejects.toThrow("host bug");
    const two = await setup({ onShipped: undefined }, { service: one.service } as never, new FileLedger(path));
    await two.cr.get(id);
    fail = false;
    await one.cr.get(id);
    expect(seen).toEqual([id]);
  });

  it("does not call onShipped for a claim another session took over", async () => {
    const { cr, service, ledger, shipped } = await setup();
    const id = await file(cr);
    await service.transition(id, shippedFix);
    // Another session claimed it a moment ago.
    const data = ledger.load();
    Object.assign(data.requests[id]!, { status: "shipped", workaroundObsolete: true, shipReported: false, shipClaimedAt: new Date().toISOString(), shipClaimId: "other" });
    ledger.save(data);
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

  it("counts maxPerCheck across every page of one check", async () => {
    const one = await setup({ dailyCap: 0 });
    for (const n of [1, 2, 3]) await file(one.cr, n);
    const two = await setup({ adoptFromInbox: { maxPerCheck: 1 } }, { service: one.service } as never);
    // One request per page, so a per-page count would adopt all three.
    const call = two.client.request.bind(two.client);
    two.client.request = (async (...args: Parameters<typeof call>) => {
      const req = args[0] as { method: string; params?: { cursor?: string } };
      if (req.method !== "changeRequests/list") return call(...args);
      const all = (await call(...args)) as { requests: StatusObject[] };
      const at = Number(req.params?.cursor ?? 0);
      return { requests: all.requests.slice(at, at + 1), ...(at + 1 < all.requests.length ? { nextCursor: String(at + 1) } : {}) };
    }) as typeof call;
    await two.cr.checkInbox();
    expect(two.cr.entries()).toHaveLength(1);
  });

  it("never adopts a declined or withdrawn request", async () => {
    const one = await setup({ dailyCap: 0 });
    const gone = await file(one.cr, 1);
    const open = await file(one.cr, 2);
    await one.cr.withdraw(gone);
    const two = await setup({ adoptFromInbox: true }, { service: one.service } as never);
    await two.cr.checkInbox();
    expect(two.cr.entries().map((e) => e.requestId)).toEqual([open]);
  });

  it("reports a shipment that a confirmation is the first read of", async () => {
    const { cr, service, shipped } = await setup();
    const id = await file(cr);
    await service.transition(id, shippedFix);
    await cr.confirm({ requestId: id, outcome: "pass", evidence: "observed" });
    await cr.checkInbox();
    expect(shipped).toEqual([id]);
  });

  it("frees an adoption slot once the request is verified, and skips a host filter that throws", async () => {
    const one = await setup({ dailyCap: 0 });
    const a = await file(one.cr, 1);
    const b = await file(one.cr, 2);
    const c = await file(one.cr, 3);
    const errors: string[] = [];
    const two = await setup(
      {
        adoptFromInbox: {
          maxAdopted: 1,
          belongsToProject: (id) => {
            if (id === c) throw new Error("filter bug");
            return true;
          },
        },
      },
      { service: one.service } as never,
    );
    await two.cr.checkInbox().catch((e: Error) => errors.push(e.message));
    expect(errors).toEqual(["filter bug"]);
    const first = two.cr.entries().map((e) => e.requestId);
    expect(first).toHaveLength(1);
    await one.service.transition(first[0]!, shippedFix);
    await two.cr.checkInbox().catch(() => undefined);
    expect(two.shipped).toEqual(first);
    await two.cr.confirm({ requestId: first[0]!, outcome: "pass", evidence: "observed" });
    await two.cr.checkInbox().catch(() => undefined);
    const ids = two.cr.entries().map((e) => e.requestId).sort();
    expect(ids).toEqual([a, b].sort());
  });

  it("keeps an adopted request's long fields out after later reads", async () => {
    const one = await setup();
    const id = await file(one.cr);
    const two = await setup({ adoptFromInbox: true }, { service: one.service } as never);
    await two.cr.checkInbox();
    const big = { type: "tool" as const, name: "x".repeat(5_000) };
    const call = two.client.request.bind(two.client);
    two.client.request = (async (...args: Parameters<typeof call>) => {
      const answer = (await call(...args)) as StatusObject;
      return (args[0] as { method: string }).method === "changeRequests/get" ? { ...answer, target: big } : answer;
    }) as typeof call;
    await two.cr.get(id);
    // The inbox names an open request's target (SEP 2026.12.13); a later, oversized one does not replace it.
    expect(two.ledger.load().requests[id]!.target).toEqual({ type: "tool", name: "tool_1" });
  });

  it("asks belongsToProject only about requests it could adopt", async () => {
    const one = await setup();
    const mine = await file(one.cr);
    const asked: string[] = [];
    const two = await setup(
      {
        adoptFromInbox: {
          belongsToProject: (id) => {
            asked.push(id);
            return true;
          },
        },
      },
      { service: one.service } as never,
    );
    await two.cr.checkInbox();
    await two.cr.checkInbox();
    expect(asked).toEqual([mine]);
  });

  it("adopts a request whose title is not a string under its id, without losing the page", async () => {
    const one = await setup({ dailyCap: 0 });
    const odd = await file(one.cr, 1);
    const fine = await file(one.cr, 2);
    const two = await setup({ adoptFromInbox: true }, { service: one.service } as never);
    const call = two.client.request.bind(two.client);
    two.client.request = (async (...args: Parameters<typeof call>) => {
      const answer = (await call(...args)) as { requests?: StatusObject[] };
      if ((args[0] as { method: string }).method !== "changeRequests/list") return answer;
      return { ...answer, requests: answer.requests!.map((r) => (r.requestId === odd ? { ...r, title: { length: 201 } } : r)) };
    }) as typeof call;
    await two.cr.checkInbox();
    const titles = Object.fromEntries(two.cr.entries().map((e) => [e.requestId, e.title]));
    expect(titles).toEqual({ [odd]: odd, [fine]: "Gap 2" });
  });

  it("counts a replay of an adopted request as this client's submission once", async () => {
    const one = await setup();
    const filed = await one.cr.submit({ ...gap(1), idempotencyKey: "key-a" });
    if (!filed.submitted) throw new Error("not filed");
    const two = await setup({ adoptFromInbox: true }, { service: one.service } as never);
    await two.cr.checkInbox();
    // The adopted request is open about the same target: pointed out, then replayed on request.
    expect(await two.cr.submit({ ...gap(1), idempotencyKey: "key-a" })).toMatchObject({ reason: "possible_duplicate" });
    await two.cr.submit({ ...gap(1), idempotencyKey: "key-a" }, { newProblem: true });
    await two.cr.submit({ ...gap(1), idempotencyKey: "key-a" }, { newProblem: true });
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
