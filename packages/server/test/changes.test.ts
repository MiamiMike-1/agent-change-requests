import { describe, expect, it } from "vitest";
import { compareVersions } from "../src/versions.js";
import { makeService, request, shippedResolution } from "./helpers.js";

const reason = (p: Promise<unknown>) => p.then(() => "ok", (e: { reason?: string }) => e.reason ?? String(e));
const DAY = 24 * 60 * 60 * 1000;

describe("compareVersions", () => {
  it("orders semantic versions, pre-releases before releases", () => {
    const sorted = ["1.10.0", "1.2.0", "1.2.0-beta.2", "1.2.0-beta.10", "v1.1", "2.0.0", "1.2.0-alpha"].sort(compareVersions);
    expect(sorted).toEqual(["v1.1", "1.2.0-alpha", "1.2.0-beta.2", "1.2.0-beta.10", "1.2.0", "1.10.0", "2.0.0"]);
    expect(compareVersions("1.0", "1.0.0")).toBe(0);
  });
});

describe("changes feed (SEP section 12)", () => {
  async function withFeed() {
    const t = makeService({ currentVersion: "1.7.0" });
    await t.service.publishChange({ version: "1.6.0", type: "added", summary: "export_report exists." });
    t.advance(DAY);
    await t.service.publishChange({
      version: "1.7.0",
      type: "added",
      summary: "list_invoices can now filter by customer.",
      changed: [{ type: "tool", name: "list_invoices" }],
      changelogUri: "https://example.com/changelog#1.7.0",
    });
    await t.service.publishChange({
      version: "1.7.0",
      type: "deprecated",
      summary: "export_csv is deprecated. Use export_report with format csv.",
      changed: [{ type: "tool", name: "export_csv" }],
      removeAfter: "2027-02-01",
    });
    return t;
  }

  it("lists changes after a version, newest first, with the current version", async () => {
    const { service } = await withFeed();
    const page = await service.changes(null, { sinceVersion: "1.6.0" });
    expect(page.currentVersion).toBe("1.7.0");
    expect(page.changes.map((c) => c.type)).toEqual(["deprecated", "added"]);
    expect(page.changes[0]).toEqual({
      version: "1.7.0",
      publishedAt: "2026-01-06T12:00:00.000Z",
      type: "deprecated",
      breaking: false,
      summary: "export_csv is deprecated. Use export_report with format csv.",
      changed: [{ type: "tool", name: "export_csv" }],
      removeAfter: "2027-02-01",
    });
    expect((await service.changes(null, { sinceVersion: "1.7.0" })).changes).toEqual([]);
    expect((await service.changes(null, { sinceVersion: "1.0.0" })).changes).toHaveLength(3);
    expect((await service.changes(null, {})).changes).toHaveLength(3);
  });

  it("lists changes after a time, and pages", async () => {
    const { service } = await withFeed();
    expect((await service.changes(null, { since: "2026-01-05T12:00:00.000Z" })).changes).toHaveLength(2);
    const first = await service.changes(null, { limit: 2 });
    expect(first.changes).toHaveLength(2);
    const second = await service.changes(null, { limit: 2, cursor: first.nextCursor! });
    expect(second.changes.map((c) => c.version)).toEqual(["1.6.0"]);
    expect(second.nextCursor).toBeUndefined();
  });

  it("refuses bad queries and bad entries", async () => {
    const { service } = await withFeed();
    expect(await reason(service.changes(null, { sinceVersion: "1.0.0", since: "2026-01-01T00:00:00Z" }))).toBe("invalid_params");
    expect(await reason(service.changes(null, { since: "yesterday" }))).toBe("invalid_params");
    expect(await reason(service.publishChange({ version: "2.0.0", type: "renamed" as never, summary: "x" }))).toBe("invalid_params");
    expect(await reason(service.publishChange({ version: "2.0.0", type: "added", summary: "x".repeat(501) }))).toBe("invalid_params");
    expect(await reason(service.publishChange({ version: "2.0.0", type: "removed", summary: "Gone.", breaking: false }))).toBe(
      "invalid_params",
    );
    expect(await reason(service.publishChange({ version: "2.0.0", type: "fixed", summary: "x", changeRequestIds: ["crq_none"] }))).toBe(
      "not_found",
    );
    expect(await reason(service.publishChange({ version: "2.0.0", type: "added", summary: "x", availability: "requester" }))).toBe(
      "invalid_params",
    );
  });

  it("marks a removed entry breaking", async () => {
    const { service } = makeService();
    const removed = await service.publishChange({ version: "2.0.0", type: "removed", summary: "export_csv is gone." });
    expect(removed.breaking).toBe(true);
  });

  it("shows each principal only its own changeRequestIds, and requester-only changes only to their owners", async () => {
    const { service } = makeService();
    const a = await service.submit("user_a", request());
    const b = await service.submit("user_b", request());
    await service.publishChange({
      version: "1.1.0",
      type: "added",
      summary: "list_things can filter by owner.",
      changeRequestIds: [a.requestId, b.requestId],
    });
    await service.publishChange({ version: "1.1.0", type: "changed", summary: "Early access for user_a.", availability: "requester", changeRequestIds: [a.requestId] });

    const forA = await service.changes("user_a");
    expect(forA.changes.map((c) => [c.summary, c.changeRequestIds])).toEqual([
      ["Early access for user_a.", [a.requestId]],
      ["list_things can filter by owner.", [a.requestId]],
    ]);
    const forB = await service.changes("user_b");
    expect(forB.changes.map((c) => [c.summary, c.changeRequestIds])).toEqual([["list_things can filter by owner.", [b.requestId]]]);
    const anon = await service.changes(null);
    expect(anon.changes).toHaveLength(1);
    expect(anon.changes[0]!.changeRequestIds).toBeUndefined();
  });

  it("counts unread breaking and deprecated changes, not additions, and clears them on reading", async () => {
    const t = makeService();
    const { service } = t;
    // First contact: what already shipped counts as read.
    await service.publishChange({ version: "1.0.0", type: "deprecated", summary: "Old." });
    expect(await service.pendingChanges("user_a")).toBe(0);

    await service.publishChange({ version: "1.1.0", type: "added", summary: "New tool." });
    await service.publishChange({ version: "1.1.0", type: "deprecated", summary: "export_csv is deprecated.", removeAfter: "2027-02-01" });
    await service.publishChange({ version: "1.1.0", type: "changed", breaking: true, summary: "list_things pages by 20." });
    expect(await service.notices("user_a")).toEqual({ updates: 0, unconfirmed: 0, changes: 2 });
    expect(await service.pendingChanges(null)).toBe(0);

    // A read whose filter leaves them out does not count as reading them.
    await service.changes("user_a", { sinceVersion: "1.1.0" });
    expect(await service.pendingChanges("user_a")).toBe(2);
    // Nor does a page that stops before them.
    await service.publishChange({ version: "1.2.0", type: "added", summary: "Newer." });
    await service.changes("user_a", { limit: 1 });
    expect(await service.pendingChanges("user_a")).toBe(2);
    await service.changes("user_a");
    expect(await service.pendingChanges("user_a")).toBe(0);
  });

  it("lets a principal turn the changes notice off and on", async () => {
    const { service } = makeService();
    expect(await service.pendingChanges("user_a")).toBe(0);
    await service.setChangeNotice("user_a", false);
    await service.publishChange({ version: "2.0.0", type: "removed", summary: "export_csv is gone." });
    expect(await service.pendingChanges("user_a")).toBe(0);
    await service.setChangeNotice("user_a", true);
    expect(await service.pendingChanges("user_a")).toBe(1);
  });

  it("gives a shared credential the public feed and no notice", async () => {
    const { service } = makeService({ isSharedCredential: (p) => p === "shared_key" });
    expect(await service.pendingChanges("shared_key")).toBe(0);
    await service.publishChange({ version: "2.0.0", type: "removed", summary: "export_csv is gone." });
    expect(await service.pendingChanges("shared_key")).toBe(0);
    expect((await service.changes("shared_key")).changes).toHaveLength(1);
  });

  it("can be turned off", async () => {
    const { service } = makeService({ changes: false });
    expect(service.changesEnabled).toBe(false);
    expect(await reason(service.changes(null))).toBe("invalid_params");
    expect(await service.pendingChanges("user_a")).toBe(0);
  });

  it("clears the notice after a caller pages through the whole feed, newest first", async () => {
    const { service } = makeService();
    expect(await service.pendingChanges("user_a")).toBe(0);
    for (let i = 0; i < 60; i += 1) {
      await service.publishChange({ version: `1.${i}.0`, type: i % 20 === 19 ? "deprecated" : "added", summary: `Entry ${i}.` });
    }
    expect(await service.pendingChanges("user_a")).toBe(3);
    const first = await service.changes("user_a");
    expect(first.nextCursor).toBeDefined();
    // Published while the caller pages: left for its next read.
    await service.publishChange({ version: "2.0.0", type: "deprecated", summary: "Late." });
    const second = await service.changes("user_a", { cursor: first.nextCursor! });
    expect(second.nextCursor).toBeUndefined();
    expect(await service.pendingChanges("user_a")).toBe(1);
    await service.changes("user_a");
    expect(await service.pendingChanges("user_a")).toBe(0);
  });

  it("counts old entries as read when a principal's first call turns the notice on", async () => {
    const { service } = makeService();
    await service.publishChange({ version: "1.0.0", type: "deprecated", summary: "Old." });
    await service.setChangeNotice("user_new", true);
    await service.changes("user_new", { sinceVersion: "2.0.0" });
    expect(await service.pendingChanges("user_new")).toBe(0);
  });

  it("works out currentVersion from the entries the caller may see", async () => {
    const { service } = makeService();
    const a = await service.submit("user_a", request());
    await service.publishChange({ version: "1.0.0", type: "added", summary: "public" });
    await service.publishChange({ version: "2.0.0", type: "fixed", summary: "for a only", availability: "requester", changeRequestIds: [a.requestId] });
    expect((await service.changes(null)).currentVersion).toBe("1.0.0");
    expect((await service.changes("user_b")).currentVersion).toBe("1.0.0");
    expect((await service.changes("user_a")).currentVersion).toBe("2.0.0");
  });

  it("keeps the newest seq a caller may not see out of the cursor", async () => {
    const { service } = makeService();
    const a = await service.submit("user_a", request());
    await service.publishChange({ version: "1.0.0", type: "added", summary: "one" });
    await service.publishChange({ version: "1.0.1", type: "added", summary: "two" });
    await service.publishChange({ version: "2.0.0", type: "fixed", summary: "for a only", availability: "requester", changeRequestIds: [a.requestId] });
    const page = await service.changes(null, { limit: 1 });
    const cursor = JSON.parse(Buffer.from(page.nextCursor!, "base64url").toString("utf8")) as { t: number };
    expect(cursor.t).toBe(2);
  });

  it("honors a cursor only on the query that made it", async () => {
    const { service } = makeService();
    for (const v of ["1.0.0", "1.1.0", "1.2.0"]) await service.publishChange({ version: v, type: "added", summary: v });
    const first = await service.changes("user_a", { sinceVersion: "1.0.0", limit: 1 });
    // The cursor carries its query, so it works alone.
    expect((await service.changes("user_a", { cursor: first.nextCursor! })).changes.map((c) => c.version)).toEqual(["1.1.0"]);
    expect((await service.changes("user_a", { sinceVersion: "1.0.0", cursor: first.nextCursor!, limit: 1 })).changes[0]!.version).toBe("1.1.0");
    expect(await reason(service.changes("user_a", { sinceVersion: "0.1.0", cursor: first.nextCursor! }))).toBe("invalid_params");
    expect(await reason(service.changes("user_a", { cursor: first.nextCursor!, limit: 2 }))).toBe("invalid_params");
    expect(await reason(service.changes("user_b", { cursor: first.nextCursor! }))).toBe("invalid_params");
    // A cursor from an earlier version holds only an offset.
    const old = Buffer.from(JSON.stringify({ o: 1 }), "utf8").toString("base64url");
    expect(await reason(service.changes("user_a", { cursor: old }))).toBe("invalid_params");
  });

  it("works out currentVersion from the run's entries, not one published while it pages", async () => {
    const { service } = makeService();
    await service.publishChange({ version: "1.0.0", type: "added", summary: "a" });
    await service.publishChange({ version: "1.1.0", type: "added", summary: "b" });
    const first = await service.changes("user_a", { limit: 1 });
    await service.publishChange({ version: "1.2.0", type: "deprecated", summary: "c" });
    const second = await service.changes("user_a", { cursor: first.nextCursor! });
    expect(second.currentVersion).toBe("1.1.0");
    expect((await service.changes("user_a")).currentVersion).toBe("1.2.0");
  });

  it("does not let a filtered run clear a deprecation it left out", async () => {
    const { service } = makeService();
    expect(await service.pendingChanges("user_a")).toBe(0);
    await service.publishChange({ version: "1.0.0", type: "deprecated", summary: "Old flag." });
    await service.publishChange({ version: "2.0.0", type: "added", summary: "New." });
    await service.publishChange({ version: "2.1.0", type: "added", summary: "Newer." });
    const first = await service.changes("user_a", { sinceVersion: "1.5.0", limit: 1 });
    await service.changes("user_a", { sinceVersion: "1.5.0", cursor: first.nextCursor!, limit: 1 });
    expect(await service.pendingChanges("user_a")).toBe(1);
  });

  it("lets entries the notice never counts pass, so a filter that skips one does not hold back a deprecation it returned", async () => {
    const { service } = makeService();
    expect(await service.pendingChanges("user_a")).toBe(0);
    await service.publishChange({ version: "1.0.1", type: "fixed", summary: "Backport." });
    await service.publishChange({ version: "2.0.0", type: "deprecated", summary: "Old flag goes." });
    expect(await service.pendingChanges("user_a")).toBe(1);
    await service.changes("user_a", { sinceVersion: "1.5.0" });
    expect(await service.pendingChanges("user_a")).toBe(0);
  });

  it("keeps the pages of a run fixed while entries are published", async () => {
    const { service } = makeService();
    expect(await service.pendingChanges("user_a")).toBe(0);
    await service.publishChange({ version: "1.0.0", type: "deprecated", summary: "a" });
    await service.publishChange({ version: "1.1.0", type: "deprecated", summary: "b" });
    const first = await service.changes("user_a", { limit: 1 });
    await service.publishChange({ version: "1.2.0", type: "deprecated", summary: "c" });
    const second = await service.changes("user_a", { cursor: first.nextCursor!, limit: 1 });
    expect([...first.changes, ...second.changes].map((c) => c.summary)).toEqual(["b", "a"]);
    expect(second.nextCursor).toBeUndefined();
    expect(await service.pendingChanges("user_a")).toBe(1);
  });

  it("keeps a notice switch made while a read is running", async () => {
    const { service } = makeService();
    expect(await service.pendingChanges("user_a")).toBe(0);
    await service.publishChange({ version: "1.0.0", type: "deprecated", summary: "a" });
    await Promise.all([service.changes("user_a"), service.setChangeNotice("user_a", false)]);
    await service.publishChange({ version: "1.1.0", type: "deprecated", summary: "b" });
    expect(await service.pendingChanges("user_a")).toBe(0);
    await service.setChangeNotice("user_a", true);
    expect(await service.pendingChanges("user_a")).toBe(1);
  });

  it("defaults currentVersion to the newest version in the feed", async () => {
    const { service } = makeService();
    expect((await service.changes(null)).currentVersion).toBe("0.0.0");
    await service.publishChange({ version: "1.10.0", type: "added", summary: "b" });
    await service.publishChange({ version: "1.9.0", type: "fixed", summary: "a backport" });
    expect((await service.changes(null)).currentVersion).toBe("1.10.0");
  });

  it("names the caller's request for a shipped fix", async () => {
    const { service } = makeService();
    const a = await service.submit("user_a", request());
    await service.transition(a.requestId, { status: "shipped", resolution: shippedResolution, version: "1.1.0" });
    await service.publishChange({ version: "1.1.0", type: "added", summary: "Owner filter.", changeRequestIds: [a.requestId] });
    expect((await service.changes("user_a", { sinceVersion: "1.0.0" })).changes[0]!.changeRequestIds).toEqual([a.requestId]);
  });
});

describe("reading the feed from a position (SEP 2026.12.17)", () => {
  const entry = (version: string, extra: Record<string, unknown> = {}) => ({ version, type: "added" as const, summary: `Change in ${version}.`, ...extra });

  it("returns only what was published after the position, whatever its version, and loads no more", async () => {
    const { service, store } = makeService();
    await service.publishChange(entry("1.0.0"));
    await service.publishChange(entry("1.1.0"));
    const first = await service.changes("user_a");
    expect(first.changes).toHaveLength(2);
    expect(first.position).toEqual(expect.any(String));

    // Nothing new: an empty page, the same version, and a position to go on from.
    const idle = await service.changes("user_a", { after: first.position! });
    expect(idle).toMatchObject({ currentVersion: "1.1.0", changes: [] });
    expect(idle.position).toEqual(expect.any(String));

    // A deprecation published under a version the caller already saw.
    await service.publishChange(entry("1.0.0", { type: "deprecated", summary: "old_tool is deprecated." }));
    const asked: (number | undefined)[] = [];
    const list = store.listChanges.bind(store);
    store.listChanges = async (afterSeq?: number) => (asked.push(afterSeq), list(afterSeq));
    const next = await service.changes("user_a", { after: idle.position! });
    expect(next.changes.map((c) => c.summary)).toEqual(["old_tool is deprecated."]);
    expect(next.currentVersion).toBe("1.1.0");
    // Not the whole feed.
    expect(asked.every((n) => typeof n === "number" && n >= 1)).toBe(true);
    // The deprecation was returned, so the notice is clear.
    expect(await service.pendingChanges("user_a")).toBe(0);
  });

  it("pages from a position with the cursor alone, and gives the position on the last page only", async () => {
    const { service } = makeService();
    await service.publishChange(entry("1.0.0"));
    const start = (await service.changes("user_a")).position!;
    for (const v of ["1.1.0", "1.2.0", "1.3.0"]) await service.publishChange(entry(v));
    const one = await service.changes("user_a", { after: start, limit: 2 });
    expect(one.changes.map((c) => c.version)).toEqual(["1.3.0", "1.2.0"]);
    expect(one.position).toBeUndefined();
    const two = await service.changes("user_a", { cursor: one.nextCursor! });
    expect(two.changes.map((c) => c.version)).toEqual(["1.1.0"]);
    expect((await service.changes("user_a", { after: two.position! })).changes).toEqual([]);
  });

  it("gives no position on a filtered read, and refuses one with a filter, from another caller, or made up", async () => {
    const { service } = makeService();
    await service.publishChange(entry("1.0.0"));
    expect((await service.changes("user_a", { sinceVersion: "0.9.0" })).position).toBeUndefined();
    const position = (await service.changes("user_a")).position!;
    await expect(service.changes("user_a", { after: position, sinceVersion: "0.9.0" })).rejects.toMatchObject({ reason: "invalid_params" });
    await expect(service.changes("user_b", { after: position })).rejects.toMatchObject({ reason: "invalid_params" });
    await expect(service.changes(null, { after: position })).rejects.toMatchObject({ reason: "invalid_params" });
    await expect(service.changes("user_a", { after: "not-a-position" })).rejects.toMatchObject({ reason: "invalid_params" });
    await expect(service.changes("user_a", { after: 5 as never })).rejects.toMatchObject({ reason: "invalid_params" });
    // One edited to name an entry released to someone else: as refused as one that does not exist.
    await service.publishChange(entry("2.0.0", { availability: "requester", releasedTo: ["user_b"] }));
    const hidden = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(position, "base64url").toString()), p: 2 })).toString("base64url");
    await expect(service.changes("user_a", { after: hidden })).rejects.toMatchObject({ reason: "invalid_params" });
    // One that names an entry the feed does not hold (a feed started over).
    const beyond = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(position, "base64url").toString()), p: 99 })).toString("base64url");
    await expect(service.changes("user_a", { after: beyond })).rejects.toMatchObject({ reason: "invalid_params" });
  });

  it("does not show a version released to someone else, and keeps a held-back notice", async () => {
    const { service } = makeService();
    await service.publishChange(entry("1.0.0"));
    const position = (await service.changes(null)).position!;
    const filed = await service.submit("user_a", request());
    await service.transition(filed.requestId, { status: "shipped", version: "2.0.0", resolution: { availability: "requester" } });
    const page = await service.changes(null, { after: position });
    expect(page.changes).toEqual([]);
    expect(page.currentVersion).toBe("1.0.0");
  });
});
