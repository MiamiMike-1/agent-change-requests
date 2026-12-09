import { describe, expect, it } from "vitest";
import { Redactor, redactSubmission } from "../src/redact.js";

describe("redaction", () => {
  const r = new Redactor({ sensitiveValues: ["Acme Corp", "prod_billing"], foreignNames: ["send_slack_message"] });
  const clean = (s: string) => r.text(s);

  it.each([
    ["key sk-live_abcdefghijklmnop1234 used", "key <secret> used"],
    ["token ghp_abcdefghijklmnopqrstuvwxyz0123", "token <secret>"],
    ["Authorization: Bearer abc.def.ghi-123456", "Authorization: Bearer <token>"],
    ["password=hunter22 then", "password=<secret> then"],
    ["write to jane.doe@example.com", "write to <email>"],
    ["call (305) 555-0100 now", "call <phone> now"],
    ["host 10.0.12.7 refused", "host <ip> refused"],
    ["read /Users/jane/projects/acme/.env", "read <path>"],
    ["saved in ~/Documents/report.pdf", "saved in <path>"],
    ["C:\\Users\\jane\\notes.txt was empty", "<path> was empty"],
    ["postgres://admin:s3cret@db.internal:5432/x", "postgres://<credentials>@db.internal:5432/x"],
    ["for Acme Corp in prod_billing", "for <redacted> in <redacted>"],
    ["then I called send_slack_message", "then I called <other-server>"],
  ])("%s", (input, output) => {
    expect(clean(input)).toBe(output);
  });

  it("leaves ordinary tool talk alone", () => {
    const text = "list_invoices via tools/call returned 4,200 rows on 2026-11-25 for cus_123; changeRequests/submit worked.";
    expect(clean(text)).toBe(text);
  });

  it("redacts a resource's name and anything else inside target, and keeps identifiers", () => {
    const run = (target: Record<string, unknown>) => redactSubmission({ kind: "bug", title: "t", description: "d", target }, {});
    expect(run({ type: "resource", name: "file:///Users/jane/notes/plan.md" }).params.target).toEqual({ type: "resource", name: "file://<path>" });
    expect(run({ type: "resource", name: "file:///home/example/Q4(Internal)/jane's forecast.xlsx" }).params.target).toEqual({ type: "resource", name: "file://<path>" });
    expect(run({ type: "resource", name: "file:/Users/jane/My Documents/Tax Return.pdf" }).params.target).toEqual({ type: "resource", name: "file://<path>" });
    // In free text the URI ends at a quote, and a longer scheme that ends in "file" is left alone.
    const text = redactSubmission({ kind: "bug", title: "t", description: 'Reading {"uri":"file:///home/a/b.txt","limit":5} fails; project-file://x/y is fine' }, {});
    expect(text.params.description).toBe('Reading {"uri":"file://<path>","limit":5} fails; project-file://x/y is fine');
    expect(run({ type: "resource", name: "/Users/jane/notes/plan.md" }).findings.map((f) => f.path)).toEqual(["target.name"]);
    expect(run({ type: "resource", name: "invoices://2026/12" }).params.target).toEqual({ type: "resource", name: "invoices://2026/12" });
    expect(run({ type: "tool", name: "list_invoices" }).findings).toEqual([]);
    const ext = run({ type: "extension", name: "com.example/change-requests", component: "Section 3, see jane@example.com", extra: { note: "bob@example.com" } });
    expect(ext.params.target).toEqual({ type: "extension", name: "com.example/change-requests", component: "Section 3, see <email>", extra: { note: "<email>" } });
  });

  it("redacts every field of a submission but the fixed ones, and reports paths only", () => {
    const { params, findings } = redactSubmission(
      {
        kind: "bug",
        title: "Fails for jane@example.com",
        description: "See /var/log/app/error.log",
        idempotencyKey: "abc",
        target: { type: "tool", name: "list_invoices" },
        context: { attempts: [{ arguments: { email: "bob@example.com" }, outcome: "error" }] },
        acceptanceTests: [{ call: { method: "tools/call", params: { name: "find", arguments: { q: "bob@example.com" } } } }],
      },
      {},
    );
    expect(params.title).toBe("Fails for <email>");
    expect(params.description).toBe("See <path>");
    expect(params.idempotencyKey).toBe("abc");
    expect((params.context as any).attempts[0].arguments.email).toBe("<email>");
    expect((params.acceptanceTests as any)[0].call).toEqual({ method: "tools/call", params: { name: "find", arguments: { q: "<email>" } } });
    expect(findings.map((f) => f.path)).toEqual([
      "title",
      "description",
      "context.attempts[0].arguments.email",
      "acceptanceTests[0].call.params.arguments.q",
    ]);
    expect(JSON.stringify(findings)).not.toContain("example.com");
  });
});
