import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileChangesLedger } from "../src/changes.js";
import { LedgerReadError } from "../src/json-file.js";
import { FileLedger, type LedgerData, type LedgerEntry } from "../src/ledger.js";

const posix = process.platform !== "win32";
const root = () => process.getuid?.() === 0;

function entry(id: string, extra: Partial<LedgerEntry> = {}): LedgerEntry {
  return { requestId: id, title: id, status: "received", submittedAt: "2026-12-09T00:00:00Z", updatedAt: "2026-12-09T00:00:00Z", ...extra };
}

describe("file ledgers", () => {
  let dir: string;
  let oldMask: number;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "acr-ledger-"));
    oldMask = process.umask(0o022);
  });
  afterEach(() => {
    process.umask(oldMask);
  });

  it.runIf(posix)("writes the ledger private to this account, and a folder it creates too", () => {
    const path = join(dir, "new", "ledger.json");
    new FileLedger(path).save({ requests: { a: entry("a", { ticket: "secret" }) }, submissions: {} });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "new")).mode & 0o777).toBe(0o700);

    const changes = join(dir, "changes.json");
    new FileChangesLedger(changes).save({ notices: [] });
    expect(statSync(changes).mode & 0o777).toBe(0o600);
  });

  it.runIf(posix)("narrows an existing world-readable ledger on the next save", () => {
    const path = join(dir, "ledger.json");
    writeFileSync(path, JSON.stringify({ requests: {}, submissions: {} }), { mode: 0o644 });
    new FileLedger(path).save({ requests: { a: entry("a") }, submissions: {} });
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("leaves no temporary files behind", () => {
    const path = join(dir, "ledger.json");
    const ledger = new FileLedger(path);
    for (let i = 0; i < 3; i++) ledger.save({ requests: { [`r${i}`]: entry(`r${i}`) }, submissions: {} });
    expect(readdirSync(dir)).toEqual(["ledger.json"]);
  });

  it("keeps another session's entries and fields when a session saves what it loaded earlier", () => {
    const path = join(dir, "ledger.json");
    const one = new FileLedger(path);
    const two = new FileLedger(path);
    one.save({ requests: { a: entry("a", { ticket: "t-a" }) }, submissions: { "2026-12-09": 1 } });

    const stale = two.load(); // has a
    one.save({ requests: { ...one.load().requests, b: entry("b", { ticket: "t-b" }) }, submissions: { "2026-12-09": 2 } });

    const { ticket: _drop, ...withoutTicket } = stale.requests["a"]!;
    stale.requests["a"] = { ...withoutTicket, status: "triaged", updatedAt: "2026-12-09T01:00:00Z" };
    stale.requests["c"] = entry("c");
    two.save(stale);

    const data: LedgerData = one.load();
    expect(Object.keys(data.requests).sort()).toEqual(["a", "b", "c"]);
    expect(data.requests["b"]?.ticket).toBe("t-b");
    expect(data.requests["a"]).toMatchObject({ status: "triaged", ticket: "t-a" });
    expect(data.submissions["2026-12-09"]).toBe(2);
  });

  it("keeps another session's notices in the changes ledger", () => {
    const path = join(dir, "changes.json");
    const one = new FileChangesLedger(path);
    const two = new FileChangesLedger(path);
    const n = (v: string) => ({ version: v, type: "removed" as const, summary: v, breaking: true, publishedAt: "2026-12-09T00:00:00Z" });
    const stale = two.load();
    one.save({ notices: [n("1")], lastVersion: "1" });
    two.save({ ...stale, notices: [n("2")], lastVersion: "2" });
    expect(one.load()).toEqual({ notices: [n("2"), n("1")], lastVersion: "2" });
  });

  it("never moves lastVersion back, and keeps a newer status another session saved", () => {
    const changes = new FileChangesLedger(join(dir, "changes.json"));
    changes.save({ notices: [], lastVersion: "2026.12.08.10" });
    changes.save({ notices: [], lastVersion: "2026.12.08.9" });
    expect(changes.load().lastVersion).toBe("2026.12.08.10");
    const semver = new FileChangesLedger(join(dir, "semver.json"));
    semver.save({ notices: [], lastVersion: "1.0.0-beta.1" });
    semver.save({ notices: [], lastVersion: "1.0.0" });
    semver.save({ notices: [], lastVersion: "1.0.0-beta.2" });
    expect(semver.load().lastVersion).toBe("1.0.0");

    const path = join(dir, "ledger.json");
    const one = new FileLedger(path);
    const stale = one.load();
    one.save({ requests: { a: entry("a", { status: "shipped", updatedAt: "2026-12-09T02:00:00Z" }) }, submissions: {} });
    stale.requests["a"] = entry("a", { status: "triaged", updatedAt: "2026-12-09T01:00:00Z", confirmed: "pass" });
    one.save(stale);
    expect(one.load().requests["a"]).toMatchObject({ status: "shipped", confirmed: "pass" });
  });

  it("reads a missing file as empty", () => {
    expect(new FileLedger(join(dir, "none.json")).load()).toEqual({ requests: {}, submissions: {} });
    expect(new FileChangesLedger(join(dir, "none2.json")).load()).toEqual({ notices: [] });
  });

  it("sets a file that is not JSON aside instead of overwriting it", () => {
    const path = join(dir, "ledger.json");
    writeFileSync(path, '{"requests": {"a": {"ticket": "keep-me"');
    const ledger = new FileLedger(path);
    expect(ledger.load()).toEqual({ requests: {}, submissions: {} });
    ledger.save({ requests: { b: entry("b") }, submissions: {} });
    const aside = readdirSync(dir).filter((f) => f.startsWith("ledger.json.unreadable-"));
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(dir, aside[0]!), "utf8")).toContain("keep-me");
    expect(Object.keys(ledger.load().requests)).toEqual(["b"]);
  });

  it.runIf(posix && !root())("throws, and replaces nothing, when the file exists but cannot be read", () => {
    const path = join(dir, "ledger.json");
    writeFileSync(path, JSON.stringify({ requests: { a: entry("a", { ticket: "keep" }) }, submissions: {} }));
    chmodSync(path, 0o000);
    const ledger = new FileLedger(path);
    expect(() => ledger.load()).toThrow(LedgerReadError);
    expect(() => ledger.save({ requests: {}, submissions: {} })).toThrow(LedgerReadError);
    chmodSync(path, 0o600);
    expect(readFileSync(path, "utf8")).toContain('"keep"');
    expect(existsSync(path)).toBe(true);
  });

  it("throws on any read failure other than a missing file (here, the path is a folder)", () => {
    const path = join(dir, "ledger.json");
    mkdirSync(path);
    expect(() => new FileLedger(path).load()).toThrow(LedgerReadError);
    expect(() => new FileChangesLedger(path).save({ notices: [] })).toThrow(LedgerReadError);
    expect(statSync(path).isDirectory()).toBe(true);
  });

  it.runIf(posix)("makes a set-aside copy private too", () => {
    const path = join(dir, "ledger.json");
    writeFileSync(path, "not json", { mode: 0o644 });
    new FileLedger(path).load();
    const aside = readdirSync(dir).find((f) => f.startsWith("ledger.json.unreadable-"))!;
    expect(statSync(join(dir, aside)).mode & 0o777).toBe(0o600);
  });

  it("sets aside valid JSON of the wrong shape, and reads a file with a byte-order mark", () => {
    const path = join(dir, "ledger.json");
    writeFileSync(path, JSON.stringify({ requests: ["x"] }));
    expect(new FileLedger(path).load()).toEqual({ requests: {}, submissions: {} });
    expect(readdirSync(dir).some((f) => f.startsWith("ledger.json.unreadable-"))).toBe(true);

    const bom = join(dir, "bom.json");
    writeFileSync(bom, "\uFEFF" + JSON.stringify({ requests: { a: entry("a") }, submissions: { d: 1 } }));
    expect(Object.keys(new FileLedger(bom).load().requests)).toEqual(["a"]);
  });

  it("drops malformed notices instead of failing to save", () => {
    const path = join(dir, "changes.json");
    writeFileSync(path, JSON.stringify({ notices: [null, 3] }));
    const ledger = new FileChangesLedger(path);
    ledger.save({ notices: [] });
    expect(ledger.load()).toEqual({ notices: [] });
  });

  it("removes a lock left by a session that died", () => {
    const path = join(dir, "ledger.json");
    new FileLedger(path).save({ requests: { a: entry("a") }, submissions: {} });
    expect(readdirSync(dir)).toEqual(["ledger.json"]);
    // A lock under the name the ledger uses, from a minute ago.
    const ledger = new FileLedger(path);
    const lock = join(dir, `.${createHash("sha256").update("ledger.json").digest("hex").slice(0, 16)}.lock`);
    writeFileSync(lock, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    expect(Object.keys(ledger.load().requests)).toEqual(["a"]);
    expect(existsSync(lock)).toBe(false);
  });

  it("keeps every entry, ticket and count when several processes save at once", async () => {
    const path = join(dir, "ledger.json");
    const dist = resolve(fileURLToPath(new URL("../dist/ledger.js", import.meta.url)));
    const script = `
      const { FileLedger } = await import(${JSON.stringify("file://" + dist)});
      const [path, who] = process.argv.slice(1);
      const ledger = new FileLedger(path);
      for (let i = 0; i < 25; i++) {
        const data = ledger.load();
        const id = who + "-" + i;
        data.requests[id] = { requestId: id, title: id, status: "received", submittedAt: "t", updatedAt: "t", ticket: "crt_" + id };
        data.submissions.d = (data.submissions.d ?? 0) + 1;
        ledger.save(data);
      }`;
    const run = (who: string) =>
      new Promise<number>((done) => spawn(process.execPath, ["--input-type=module", "-e", script, path, who], { stdio: "inherit" }).on("exit", (c) => done(c ?? 1)));
    const codes = await Promise.all(["a", "b", "c", "d"].map(run));
    expect(codes).toEqual([0, 0, 0, 0]);
    const data = new FileLedger(path).load();
    expect(Object.keys(data.requests)).toHaveLength(100);
    expect(Object.values(data.requests).every((e) => e.ticket === `crt_${e.requestId}`)).toBe(true);
    expect(data.submissions["d"]).toBe(100);
  }, 30_000);
});
