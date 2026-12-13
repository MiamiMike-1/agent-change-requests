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

describe("local paths in other forms (client 0.8.0)", () => {
  const clean = (description: string) => redactSubmission({ kind: "bug", title: "t", description }).params.description;

  it("removes paths carried by app file links, shares, empty-host URIs and this machine's own host", () => {
    expect(clean("open editor://file/home/dana/acme/src/app.ts:12 now")).toBe("open editor://<path> now");
    expect(clean("see smb://fileserver/finance/q3.xlsx")).toBe("see smb://<path>");
    expect(clean("see smb://user:pass@intranet/private-folder")).toBe("see smb://<path>");
    expect(clean("a repo:///srv/acme/repo link")).toBe("a repo:///<path> link");
    expect(clean("call http://localhost:3000/api/customers/acme")).toBe("call http://localhost:3000/<path>");
    expect(clean("call http://127.0.0.1:3000/private-route")).toBe("call http://<ip>:3000/<path>");
    expect(clean("call localhost:3000/api/customers/acme")).toBe("call localhost:3000/<path>");
    expect(clean("dev server on ws://localhost:8080 is up")).toBe("dev server on ws://localhost:8080 is up");
    expect(clean("but https://example.com/docs stays")).toBe("but https://example.com/docs stays");
    expect(clean("server resources resource://invoices/2024/123 and repo://acme/widgets/issues/12 stay")).toBe(
      "server resources resource://invoices/2024/123 and repo://acme/widgets/issues/12 stay",
    );
  });

  it("leaves text it already cleaned as it is", () => {
    for (const input of [
      "open editor://file/home/dana/x.ts",
      "see smb://fileserver/finance/q3.xlsx",
      "a repo:///srv/acme/repo link",
      "call http://localhost:3000/api/x",
      'opened "file:///Users/dana/My Docs/plan.txt"',
      "file:///Users/dana/plan.txt",
      "C:/Users/dana/plan.txt",
    ]) {
      const once = clean(input);
      expect(clean(once)).toBe(once);
    }
  });

  it("redacts an app's own local schemes when given", () => {
    const out = redactSubmission({ kind: "bug", title: "t", description: "see myeditor:open?path=/srv/acme/a.ts now" }, { localSchemes: ["myeditor"] });
    expect(out.params.description).toBe("see myeditor:<path> now");
  });

  it("removes drive-letter paths written with forward slashes, not URI schemes", () => {
    expect(clean("saved to C:/Users/dana/Documents/report.pdf today")).toBe("saved to <path> today");
    expect(clean("https://example.com/a")).toBe("https://example.com/a");
    expect(clean("Q:/A session, option c:/d")).toBe("Q:/A session, option c:/d");
  });

  it("removes a quoted file URI that holds spaces", () => {
    expect(clean('opened "file:///Users/dana/My Documents/plan.txt" twice')).toBe('opened "file://<path>" twice');
    expect(clean(`opened "file:///Users/dana/it's here/a.txt" twice`)).toBe('opened "file://<path>" twice');
  });

  it("runs the path rules over an identifier target name that holds a path, and leaves other names alone", () => {
    const name = (type: string, value: string) =>
      (redactSubmission({ kind: "bug", title: "t", description: "d", target: { type, name: value } }).params.target as { name: string }).name;
    expect(name("tool", "/home/dana/bin/export.sh")).toBe("<path>");
    expect(name("prompt", "C:\\Users\\dana\\prompts\\x")).toBe("<path>");
    expect(name("tool", "file:read")).toBe("file:read");
    expect(name("tool", "file:///home/dana/Acme Merger Docs/plan.txt")).toBe("file://<path>");
    expect(name("tool", "list_invoices")).toBe("list_invoices");
    expect(name("tool", "/fs/read")).toBe("/fs/read");
    expect(name("resource", "file:///Users/dana/My Documents/a.txt")).toBe("file://<path>");
  });
});

describe("secrets in target names", () => {
  it("removes a secret pasted into a tool or extension name, and keeps ordinary identifiers", () => {
    for (const type of ["tool", "extension"]) {
      const { params } = redactSubmission({ kind: "bug", title: "t", description: "d", target: { type, name: "Bearer sampletoken1234567890" } });
      expect((params.target as { name: string }).name).toBe("Bearer <token>");
    }
    expect((redactSubmission({ kind: "bug", title: "t", description: "d", target: { type: "tool", name: "list_invoices" } }).params.target as { name: string }).name).toBe("list_invoices");
  });

  it("keeps long tool names and names that start like a key prefix", () => {
    for (const name of ["list_invoices_for_customer_by_period_2024_v2_extended", "pk_lookup_customer_records", "sk_search_documents_by_tag", "password:reset", "com.example/enterprise-audit-logging-compatibility-v2026"]) {
      const { params } = redactSubmission({ kind: "bug", title: "t", description: "d", target: { type: "tool", name } });
      expect((params.target as { name: string }).name).toBe(name);
    }
  });

  it("removes a host's sensitive value from a tool name whole, before the path rules", () => {
    const { params } = redactSubmission(
      { kind: "bug", title: "t", description: "d", target: { type: "tool", name: "/home/alex/Project AcmeMerger" } },
      { sensitiveValues: ["/home/alex/Project AcmeMerger"] },
    );
    expect((params.target as { name: string }).name).toBe("<redacted>");
  });

  it("removes a provider key pasted into a tool name", () => {
    const { params } = redactSubmission({ kind: "bug", title: "t", description: "d", target: { type: "tool", name: "sk-ant-api03-abcdEFGH1234ijklMNOP" } });
    expect((params.target as { name: string }).name).toBe("<secret>");
  });

  it("applies the host's local schemes to a tool name with no //", () => {
    const { params, findings } = redactSubmission(
      { kind: "bug", title: "t", description: "d", target: { type: "tool", name: "myeditor:open?path=/srv/acme/a.ts" } },
      { localSchemes: ["myeditor"] },
    );
    expect((params.target as { name: string }).name).toBe("myeditor:<path>");
    expect(findings.some((f) => f.path === "target.name")).toBe(true);
  });

  it("removes both the credentials and the local path from a URL in a tool name", () => {
    const { params } = redactSubmission({ kind: "bug", title: "t", description: "d", target: { type: "tool", name: "https://alice:password@localhost/private-project/data" } });
    const name = (params.target as { name: string }).name;
    expect(name).not.toContain("password");
    expect(name).not.toContain("private-project");
  });
});
