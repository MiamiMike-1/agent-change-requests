#!/usr/bin/env node
/**
 * The build side of the demo: what a vendor's CI or release script does once the fix
 * is merged. It runs each request's acceptance tests against the fixed version, in a
 * throwaway server with the demo's fixtures (SEP section 4), moves every open request
 * about list_invoices to shipped with those per-test outcomes, records the build
 * stages for the scorecard, and publishes the change to the changes feed (SEP section 12).
 * A test that cannot be run is reported as not_evaluated, never as pass.
 *
 *   node dist/ship.js [path/to/requests.db] [version]
 */
import { runAcceptanceTest } from "@agent-change-requests/client";
import { ChangeRequestService, type AcceptanceTest, type TestOutcome } from "@agent-change-requests/server";
import { SqliteStore } from "@agent-change-requests/server/sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { FIXED_IN, createInvoiceServer } from "./server.js";

const OPEN = ["received", "needs_info", "triaged", "planned", "building"] as const;

/** Runs each test against a fresh server at `version`, with no stored requests and no real user. */
export async function evaluateTests(tests: AcceptanceTest[], version: string): Promise<{ index: number; outcome: TestOutcome }[]> {
  const out: { index: number; outcome: TestOutcome }[] = [];
  for (const [index, test] of tests.entries()) {
    let outcome: TestOutcome = "not_evaluated";
    try {
      const { server } = createInvoiceServer({ version, store: ":memory:", principal: "ci" });
      const client = new Client({ name: "ship-ci", version: "1.0.0" });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(a), client.connect(b)]);
      // Only calls this server can answer without side effects. list_invoices is read-only.
      const name = (test.call.params as { name?: string } | undefined)?.name;
      if (test.call.method === "tools/call" && name === "list_invoices") {
        outcome = (await runAcceptanceTest(client, test as never)).outcome;
      }
      await client.close();
    } catch {
      outcome = "not_evaluated";
    }
    out.push({ index, outcome });
  }
  return out;
}

export async function shipFix(storePath: string, version = FIXED_IN): Promise<string[]> {
  const service = new ChangeRequestService({ store: SqliteStore.open(storePath) });
  // Every page first, then the changes: a status change could move a request between pages.
  const open: Awaited<ReturnType<typeof service.listAll>>["items"] = [];
  let cursor: string | undefined;
  do {
    const page = await service.listAll({ status: [...OPEN], ...(cursor ? { cursor } : {}) });
    open.push(...page.items.filter((r) => r.target?.type === "tool" && r.target.name === "list_invoices"));
    cursor = page.nextCursor && page.nextCursor !== cursor ? page.nextCursor : undefined;
  } while (cursor);
  const shipped: string[] = [];
  for (const request of open) {
    const at = () => new Date().toISOString();
    // Walk the lifecycle from wherever the request is: triaged, planned, building, shipped.
    const path = ["triaged", "planned", "building"] as const;
    const from = path.indexOf(request.status as (typeof path)[number]);
    for (const status of path.slice(from + 1)) {
      await service.transition(request.requestId, { status });
      if (status === "planned") await service.recordStage(request.requestId, "approved", at());
    }
    await service.recordStage(request.requestId, "built", at());
    await service.recordStage(request.requestId, "merged", at());
    await service.recordStage(request.requestId, "published", at());
    await service.transition(request.requestId, {
      status: "shipped",
      version,
      message: "list_invoices now accepts customer_id and status.",
      resolution: {
        availability: "all",
        changed: [{ type: "tool", name: "list_invoices" }],
        workaroundObsolete: true,
        tests: await evaluateTests(request.acceptanceTests ?? [], version),
      },
    });
    shipped.push(request.requestId);
  }
  // One feed entry for everyone, asked for or not. Each requester also sees its own request id on it.
  // Running the script twice publishes the entry once.
  const published = await service.changes(null);
  if (!published.changes.some((c) => c.version === version && c.type === "added")) {
    await service.publishChange({
      version,
      type: "added",
      summary: "list_invoices can now filter by customer_id and status.",
      changed: [{ type: "tool", name: "list_invoices" }],
      changeRequestIds: shipped,
    });
  }
  return shipped;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [storePath = "demo-state/requests.db", version] = process.argv.slice(2);
  const shipped = await shipFix(storePath, version);
  console.log(shipped.length ? `Shipped ${shipped.join(", ")} in ${version ?? FIXED_IN}.` : "No open requests about list_invoices.");
}
