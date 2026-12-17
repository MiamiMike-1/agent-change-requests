import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { specRevisionLine } from "../src/notice.js";
import { SPEC_VERSION } from "../src/types.js";
import { compareVersions } from "../src/versions.js";
import { makeService, request } from "./helpers.js";
import { ChangeRequestService } from "../src/service.js";
import { MemoryStore } from "../src/store.js";

const root = new URL("../../../", import.meta.url);
const revisions = JSON.parse(readFileSync(new URL("spec-revisions.json", root), "utf8")) as {
  revisions: { version: string; type: string; summary: string; breaking?: boolean }[];
};

describe("the revision line for a maintainers' endpoint", () => {
  it("names the revision and the feed tool, and nothing else", () => {
    expect(specRevisionLine()).toBe(
      `This endpoint is at revision ${SPEC_VERSION} of the Agent Change Requests extension. If you implement an older revision, call whats_new with sinceVersion set to yours to see what changed.`,
    );
    expect(specRevisionLine({ extensionName: "Example Extension", revision: "1.2", feedToolName: "changes" })).toContain("revision 1.2 of Example Extension");
  });
});

describe("revision order (SEP section 1)", () => {
  it("compares parts as numbers, with a same-day .N newer than the plain date", () => {
    expect(compareVersions("2026.12.04.1", "2026.12.04")).toBe(1);
    expect(compareVersions("2026.12.10", "2026.12.9")).toBe(1);
    expect(compareVersions("2026.12.04", "2026.12.04.0")).toBe(0);
    expect(compareVersions("2026.12.04.2", "2026.12.05")).toBe(-1);
  });

  it("treats another spelling of the same numbers as the same revision", () => {
    expect(compareVersions("2026.12.04.3", "2026.12.04.03")).toBe(0);
    expect(compareVersions("2026.12.4", "2026.12.04")).toBe(0);
    expect(compareVersions("2026.12.04.10", "2026.12.04.9")).toBe(1);
  });
});

describe("the spec revision", () => {
  it("is the same in the package, the revisions list and the SEP's preamble", () => {
    expect(revisions.revisions[0]!.version).toBe(SPEC_VERSION);
    const sep = readFileSync(new URL("SEP-0000-agent-change-requests.md", root), "utf8");
    expect(sep).toContain(`| Revision | ${SPEC_VERSION} `);
  });

  it("lists revisions in the shape of changes feed entries, so an endpoint can publish them as is", async () => {
    const { service } = makeService({ currentVersion: SPEC_VERSION });
    for (const entry of [...revisions.revisions].reverse()) await service.publishChange(entry as never);
    const page = await service.changes(null, {});
    expect(page.currentVersion).toBe(SPEC_VERSION);
    expect(page.changes).toHaveLength(revisions.revisions.length);
    expect(page.changes.some((c) => c.breaking)).toBe(true);
  });
});

describe("publishedRevision", () => {
  it("is the newest version every caller can see, up to the bound, or null", async () => {
    const { service } = makeService({});
    expect(await service.publishedRevision()).toBeNull();
    await service.publishChange({ version: "2026.12.04", type: "added", summary: "A." } as never);
    await service.publishChange({ version: "2026.12.04.1", type: "added", summary: "B." } as never);
    await service.publishChange({ version: "2026.12.20", type: "added", summary: "C." } as never);
    expect(await service.publishedRevision()).toBe("2026.12.20");
    expect(await service.publishedRevision("2026.12.13")).toBe("2026.12.04.1");
  });
});

describe("feedCeiling", () => {
  it("leaves entries past the ceiling unread for a new reader, so they count once shown", async () => {
    let ceiling: string | null = "2026.12.03";
    const { service } = makeService({ feedCeiling: () => ceiling });
    await service.publishChange({ version: "2026.12.03", type: "added", summary: "Old." } as never);
    await service.publishChange({ version: "2026.12.04", type: "changed", breaking: true, summary: "Hidden." } as never);
    const first = await service.changes("user_a", {});
    expect(first.changes.map((c) => c.version)).toEqual(["2026.12.03"]);
    expect(await service.pendingChanges("user_b")).toBe(0);
    ceiling = "2026.12.04";
    // Both first met the feed while the entry was hidden: it is news to both once shown.
    expect(await service.pendingChanges("user_a")).toBe(1);
    expect(await service.pendingChanges("user_b")).toBe(1);
  });
});

describe("feedCeiling with a backport after a hidden revision", () => {
  it("keeps the hidden entry unread for new and existing readers", async () => {
    let ceiling: string | null = "2026.12.03";
    const { service } = makeService({ feedCeiling: () => ceiling });
    await service.publishChange({ version: "2026.12.03", type: "added", summary: "Old." } as never);
    // An existing reader, placed before the rest.
    expect(await service.pendingChanges("old_reader")).toBe(0);
    await service.publishChange({ version: "2026.12.04", type: "changed", breaking: true, summary: "Hidden." } as never);
    await service.publishChange({ version: "2026.12.03", type: "added", summary: "Backport." } as never);
    // A new reader meets the feed now, and the existing one reads it.
    expect(await service.pendingChanges("new_reader")).toBe(0);
    await service.changes("old_reader", {});
    ceiling = "2026.12.04";
    expect(await service.pendingChanges("new_reader")).toBe(1);
    expect(await service.pendingChanges("old_reader")).toBe(1);
  });
});

describe("feedCeiling across pages", () => {
  it("keeps the run's ceiling, so a raised ceiling neither repeats an entry nor marks an unreturned one read", async () => {
    let ceiling: string | null = "2026.12.03";
    const { service } = makeService({ feedCeiling: () => ceiling });
    await service.publishChange({ version: "2026.12.03", type: "added", summary: "Old." } as never);
    expect(await service.pendingChanges("reader")).toBe(0);
    await service.publishChange({ version: "2026.12.04", type: "changed", breaking: true, summary: "Hidden." } as never);
    await service.publishChange({ version: "2026.12.03", type: "added", summary: "Backport." } as never);
    const first = await service.changes("reader", { limit: 1 });
    ceiling = "2026.12.04";
    const seen = [...first.changes.map((c) => c.summary)];
    let cursor = first.nextCursor;
    while (cursor) {
      const page = await service.changes("reader", { cursor });
      seen.push(...page.changes.map((c) => c.summary));
      cursor = page.nextCursor;
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).not.toContain("Hidden.");
    expect(await service.pendingChanges("reader")).toBe(1);
  });
});

describe("feedCeiling and edited cursors", () => {
  it("never lets a cursor's ceiling raise the server's", async () => {
    const { service } = makeService({ feedCeiling: () => "2026.12.03" });
    await service.publishChange({ version: "2026.12.03", type: "added", summary: "Old." } as never);
    await service.publishChange({ version: "2026.12.04", type: "changed", breaking: true, summary: "Hidden." } as never);
    await service.publishChange({ version: "2026.12.03", type: "added", summary: "Backport." } as never);
    const first = await service.changes(null, { limit: 1 });
    const body = JSON.parse(Buffer.from(first.nextCursor!, "base64url").toString("utf8"));
    body.c = "2026.12.09";
    const forged = Buffer.from(JSON.stringify(body), "utf8").toString("base64url");
    // A cursor whose ceiling is above the server's is refused: it never reveals an entry.
    await expect(service.changes(null, { cursor: forged })).rejects.toThrow(/Start again/);
  });
});

describe("feedCeiling lowered between pages", () => {
  it("refuses the cursor rather than skip entries the lower ceiling no longer counts", async () => {
    let ceiling: string | null = "2026.12.04";
    const { service } = makeService({ feedCeiling: () => ceiling });
    await service.publishChange({ version: "2026.12.03", type: "added", summary: "Older." } as never);
    await service.publishChange({ version: "2026.12.04", type: "added", summary: "Newer." } as never);
    const first = await service.changes(null, { limit: 1 });
    expect(first.nextCursor).toBeDefined();
    ceiling = "2026.12.03";
    await expect(service.changes(null, { cursor: first.nextCursor! })).rejects.toThrow(/Start again/);
    ceiling = null;
    await expect(service.changes(null, { cursor: first.nextCursor! })).rejects.toThrow(/Start again/);
    // Starting again gives what the ceiling allows now.
    ceiling = "2026.12.03";
    expect((await service.changes(null, {})).changes.map((c) => c.summary)).toEqual(["Older."]);
  });

  it("reads under the ceiling a request passes, not the live one", async () => {
    const { service } = makeService({ feedCeiling: () => "2026.12.04" });
    await service.publishChange({ version: "2026.12.03", type: "added", summary: "Older." } as never);
    await service.publishChange({ version: "2026.12.04", type: "added", summary: "Newer." } as never);
    const page = await service.withFeedCeiling("2026.12.03").changes(null, {});
    expect(page.changes.map((c) => c.summary)).toEqual(["Older."]);
    expect((await service.withFeedCeiling(null).changes(null, {})).changes).toEqual([]);
    // The service itself still reads the live ceiling.
    expect((await service.changes(null, {})).changes).toHaveLength(2);
  });

  it("starts a new reader where the page it read left off, not where a moved ceiling would", async () => {
    let ceiling: string | null = "2026.12.03";
    const { service } = makeService({ feedCeiling: () => ceiling });
    await service.publishChange({ version: "2026.12.03", type: "added", summary: "Older." } as never);
    await service.publishChange({ version: "2026.12.04", type: "changed", breaking: true, summary: "Newer." } as never);
    // The page is read under 2026.12.03 while the live ceiling has already moved on.
    ceiling = "2026.12.04";
    const view = service.withFeedCeiling("2026.12.03");
    // First contact through the page: the reader starts before the entry the page hid.
    await view.changes("reader", {});
    expect(await service.pendingChanges("reader")).toBe(1);
    // The notice count of a request follows its revision too.
    expect(await service.withFeedCeiling("2026.12.03").pendingChanges("reader")).toBe(0);
  });
});

describe("withFeedCeiling views", () => {
  it("count as their service for status events, so a view per request adds no listener", async () => {
    const { subscribeOnce } = await import("../src/middleware.js");
    const { service } = makeService({ feedCeiling: () => null });
    const events: unknown[] = [];
    const publish = (e: unknown) => void events.push(e);
    subscribeOnce(service, publish as never);
    subscribeOnce(service.withFeedCeiling("2026.12.03"), publish as never);
    subscribeOnce(service.withFeedCeiling(null).withFeedCeiling("2026.12.04"), publish as never);
    const filed = await service.submit("user_a", request());
    await service.transition(filed.requestId, { status: "declined", message: "No." });
    await new Promise((r) => setTimeout(r, 0));
    expect(events).toHaveLength(1);
  });
});

describe("withFeedCeiling on a subclass", () => {
  it("is refused, since a view cannot reach a subclass's private fields", () => {
    class Sub extends ChangeRequestService {}
    const sub = new Sub({ store: new MemoryStore(), feedCeiling: () => null });
    expect(() => sub.withFeedCeiling("2026.12.03")).toThrow(/subclass/);
  });
});
