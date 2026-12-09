import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runDemo } from "../src/run.js";
import { FIXTURE_CUSTOMER } from "../src/server.js";
import { evaluateTests } from "../src/ship.js";

it("runs the loop end to end, from the gap to a confirmed shipped change", async () => {
  const result = await runDemo(mkdtempSync(join(tmpdir(), "acr-demo-")));
  expect(result).toMatchObject({ callsWithWorkaround: 5, callsAfterFix: 1, testBeforeFix: "fail", confirmation: "pass" });
  expect(result.transcript).toContain("Note from Invoices: 1 of your change requests has an update.");
  expect(result.transcript).toContain("Totalling one customer's unpaid invoices for <redacted>");
  expect(result.transcript).not.toMatch(/receives[^\n]*Acme Corp/);
  expect(result.changesSeen).toEqual([{ version: "1.1.0", type: "added", changeRequestIds: [result.requestId] }]);
});

it("reports what the ship script actually ran, never an assumed pass", async () => {
  const test = {
    call: { method: "tools/call" as const, params: { name: "list_invoices", arguments: { customer_id: FIXTURE_CUSTOMER, status: "unpaid" } } },
    expect: { textContains: [FIXTURE_CUSTOMER], structuredContentSchema: { type: "object", properties: { invoices: { type: "array", minItems: 1 } } } },
  };
  const other = { call: { method: "tools/call" as const, params: { name: "delete_invoice", arguments: { id: "inv_0001" } } } };
  expect(await evaluateTests([test, other], "1.1.0")).toEqual([
    { index: 0, outcome: "pass" },
    { index: 1, outcome: "not_evaluated" },
  ]);
  // The same test against the version that still has the gap fails.
  expect(await evaluateTests([test], "1.0.0")).toEqual([{ index: 0, outcome: "fail" }]);
});

it("ships every open request about list_invoices, past the first page", async () => {
  const { ChangeRequestService } = await import("@agent-change-requests/server");
  const { SqliteStore } = await import("@agent-change-requests/server/sqlite");
  const { shipFix } = await import("../src/ship.js");
  const path = join(mkdtempSync(join(tmpdir(), "acr-ship-")), "requests.db");
  const service = new ChangeRequestService({ store: SqliteStore.open(path), dailyCap: 0 } as never);
  const ids: string[] = [];
  for (let n = 0; n < 60; n++) {
    const filed = await service.submit(`user_${n}`, {
      kind: "missing_capability",
      title: `Filter invoices ${n}`,
      description: `Request number ${n}.`,
      target: { type: "tool", name: "list_invoices" },
      idempotencyKey: `key-${n}`,
    });
    ids.push(filed.requestId);
  }
  const shipped = await shipFix(path, "1.1.0");
  expect(shipped.sort()).toEqual(ids.sort());
});
