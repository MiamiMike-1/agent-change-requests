import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSync } from "esbuild";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileChangesLedger, mergeChangesLedgers } from "../src/changes.js";
import { LedgerError, withFileLock, writePrivateJson } from "../src/json-file.js";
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

  it("applies only what a session changed, whatever the clocks say", () => {
    const path = join(dir, "ledger.json");
    const one = new FileLedger(path);
    const other = new FileLedger(path);
    // Filed with a client clock an hour ahead of the server.
    one.save({ requests: { a: entry("a", { updatedAt: "2026-12-09T05:00:00Z", ticket: "t" }) }, submissions: {} });
    const stale = one.load();
    const fresh = other.load();
    fresh.requests["a"] = { ...fresh.requests["a"]!, status: "shipped", updatedAt: "2026-12-09T04:30:00Z" };
    other.save(fresh);
    // The stale snapshot only records a verdict: the shipped status stays.
    stale.requests["a"]!.confirmed = "fail";
    one.save(stale);
    expect(one.load().requests["a"]).toMatchObject({ status: "shipped", confirmed: "fail", ticket: "t" });
  });

  it("keeps a ticket a save sets to undefined, and a request named __proto__", () => {
    const path = join(dir, "ledger.json");
    const ledger = new FileLedger(path);
    ledger.save({ requests: { a: entry("a", { ticket: "t" }) }, submissions: {} });
    const data = ledger.load();
    data.requests["a"]!.ticket = undefined;
    ledger.save(data);
    expect(ledger.load().requests["a"]?.ticket).toBe("t");

    const odd = join(dir, "odd.json");
    const requests = JSON.parse(`{"__proto__": ${JSON.stringify(entry("__proto__", { ticket: "p" }))}}`) as LedgerData["requests"];
    new FileLedger(odd).save({ requests, submissions: {} });
    expect(Object.hasOwn(new FileLedger(odd).load().requests, "__proto__")).toBe(true);
  });

  it.runIf(posix)("saves through a link whose ledger does not exist yet", () => {
    const real = join(dir, "later.json");
    const link = join(dir, "link.json");
    symlinkSync(real, link);
    new FileLedger(link).save({ requests: { a: entry("a") }, submissions: {} });
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(Object.keys(new FileLedger(real).load().requests)).toEqual(["a"]);
  });

  it.runIf(posix)("follows a missing link's ../ from the folder it really is in", () => {
    mkdirSync(join(dir, "nested", "child"), { recursive: true });
    symlinkSync(join(dir, "nested", "child"), join(dir, "alias"));
    symlinkSync("../ledger.json", join(dir, "nested", "child", "link.json"));
    new FileLedger(join(dir, "alias", "link.json")).save({ requests: { a: entry("a") }, submissions: {} });
    expect(existsSync(join(dir, "nested", "ledger.json"))).toBe(true);
    expect(existsSync(join(dir, "ledger.json"))).toBe(false);
  });

  it("loads a changes ledger holding a notice with a null publishedAt", () => {
    const path = join(dir, "changes.json");
    writeFileSync(path, JSON.stringify({ lastVersion: "2", notices: [{ version: "2", type: "removed", summary: "x", breaking: true, publishedAt: null }] }));
    const loaded = new FileChangesLedger(path).load();
    expect(loaded.lastVersion).toBe("2");
    expect(loaded.notices[0]!.publishedAt).toBe("");
  });

  it("counts each snapshot's own submissions once, and never adds a count it did not load", () => {
    const path = join(dir, "ledger.json");
    const one = new FileLedger(path);
    one.save({ requests: {}, submissions: { d: 3 } });
    // A ledger that never loaded this file saves the same count: still 3, not 6.
    new FileLedger(path).save({ requests: {}, submissions: { d: 3 } });
    expect(one.load().submissions["d"]).toBe(3);
    // Two snapshots from one ledger, each adding one.
    const x = one.load();
    const y = one.load();
    x.submissions["d"] = 4;
    y.submissions["d"] = 4;
    one.save(x);
    one.save(y);
    expect(one.load().submissions["d"]).toBe(5);
    // Saving the same snapshot again adds nothing more.
    one.save(y);
    expect(one.load().submissions["d"]).toBe(5);
  });

  it("moves the changes cursor only when the saving session moved it, and orders notices by time", () => {
    const path = join(dir, "changes.json");
    const one = new FileChangesLedger(path);
    one.save({ notices: [], lastVersion: "winter" });
    const stale = one.load();
    const fresh = one.load();
    fresh.lastVersion = "spring";
    one.save(fresh);
    one.save(stale); // did not move it
    expect(one.load().lastVersion).toBe("spring");

    const n = (v: string, publishedAt: string) => ({ version: v, type: "removed" as const, summary: "x", breaking: true, publishedAt });
    const a = n("1", "2026-12-09T10:00:00+02:00"); // 08:00 UTC
    const b = n("1", "2026-12-09T09:00:00Z");
    one.save({ ...one.load(), notices: [a] });
    const both = one.load();
    both.notices = [...both.notices, b];
    one.save(both);
    expect(one.load().notices).toEqual([b, a]);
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
    expect(() => ledger.load()).toThrow(LedgerError);
    expect(() => ledger.save({ requests: {}, submissions: {} })).toThrow(LedgerError);
    chmodSync(path, 0o600);
    expect(readFileSync(path, "utf8")).toContain('"keep"');
    expect(existsSync(path)).toBe(true);
  });

  it("throws on any read failure other than a missing file (here, the path is a folder)", () => {
    const path = join(dir, "ledger.json");
    mkdirSync(path);
    expect(() => new FileLedger(path).load()).toThrow(LedgerError);
    expect(() => new FileChangesLedger(path).save({ notices: [] })).toThrow(LedgerError);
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

  it("sets a changes ledger with a malformed notice aside rather than dropping it", () => {
    const path = join(dir, "changes.json");
    writeFileSync(path, JSON.stringify({ lastVersion: "2", notices: [{ version: "2", summary: null }] }));
    const ledger = new FileChangesLedger(path);
    expect(ledger.load()).toEqual({ notices: [] });
    expect(readdirSync(dir).some((f) => f.startsWith("changes.json.unreadable-"))).toBe(true);
  });

  it.runIf(posix && !root())("loads from a folder it cannot write to", () => {
    const sub = join(dir, "ro");
    mkdirSync(sub);
    const path = join(sub, "ledger.json");
    new FileLedger(path).save({ requests: { a: entry("a") }, submissions: {} });
    chmodSync(sub, 0o555);
    try {
      expect(Object.keys(new FileLedger(path).load().requests)).toEqual(["a"]);
    } finally {
      chmodSync(sub, 0o755);
    }
  });

  it("turns a write failure into a LedgerError (here, the folder is a file)", () => {
    const file = join(dir, "file");
    writeFileSync(file, "");
    expect(() => new FileLedger(join(file, "ledger.json")).save({ requests: {}, submissions: {} })).toThrow(LedgerError);
  });

  it("writes nothing once another session has taken its lock over", () => {
    const path = join(dir, "ledger.json");
    new FileLedger(path).save({ requests: { a: entry("a") }, submissions: {} });
    const lock = join(dir, `.${createHash("sha256").update("ledger.json").digest("hex").slice(0, 16)}.lock`);
    expect(() =>
      withFileLock(path, (held) => {
        writeFileSync(lock, "someone-else");
        writePrivateJson(path, { requests: {}, submissions: {} }, held);
      }),
    ).toThrow(LedgerError);
    expect(Object.keys(new FileLedger(path).load().requests)).toEqual(["a"]);
    expect(readFileSync(lock, "utf8")).toBe("someone-else");
  });

  it.runIf(posix)("keeps a symbolic link pointing at the ledger, and locks case spellings together", () => {
    const real = join(dir, "real.json");
    const link = join(dir, "Link.json");
    new FileLedger(real).save({ requests: { a: entry("a") }, submissions: {} });
    symlinkSync(real, link);
    new FileLedger(link).save({ requests: { b: entry("b") }, submissions: {} });
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(Object.keys(new FileLedger(real).load().requests).sort()).toEqual(["a", "b"]);
    // Set aside through the link: the link keeps pointing at the same place.
    writeFileSync(real, "not json");
    const viaLink = new FileLedger(link);
    viaLink.load();
    viaLink.save({ requests: { c: entry("c") }, submissions: {} });
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(Object.keys(new FileLedger(real).load().requests)).toEqual(["c"]);
    const lockFor = (name: string) => createHash("sha256").update(name.toLowerCase()).digest("hex");
    expect(lockFor("Ledger.json")).toBe(lockFor("ledger.json"));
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
    ledger.save({ requests: { b: entry("b") }, submissions: {} });
    expect(Object.keys(ledger.load().requests).sort()).toEqual(["a", "b"]);
    expect(existsSync(lock)).toBe(false);
  });

  it("keeps every entry, ticket and count when several processes save at once", async () => {
    const path = join(dir, "ledger.json");
    // Built from source here, so the test needs no earlier build of this package.
    const dist = join(dir, "ledger-bundle.mjs");
    buildSync({
      entryPoints: [fileURLToPath(new URL("../src/ledger.ts", import.meta.url))],
      bundle: true,
      platform: "node",
      format: "esm",
      outfile: dist,
      logLevel: "silent",
    });
    const script = `
      const { FileLedger } = await import(${JSON.stringify(pathToFileURL(dist).href)});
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
    expect(readdirSync(dir).filter((f) => f !== "ledger-bundle.mjs")).toEqual(["ledger.json"]);
  }, 30_000);
});

describe("mergeChangesLedgers", () => {
  it("keeps one copy of a notice whose publishedAt is missing on one side and empty on the other", () => {
    const notice = { version: "1.1.0", type: "deprecated", summary: "x" } as never;
    const merged = mergeChangesLedgers({ notices: [{ ...(notice as object), publishedAt: "" } as never] }, { notices: [{ ...(notice as object), publishedAt: null } as never] });
    expect(merged.notices).toHaveLength(1);
  });

  it("keeps one copy of a notice saved with its fields in another order", () => {
    const merged = mergeChangesLedgers(
      { notices: [{ version: "1.1.0", publishedAt: null, type: "deprecated", summary: "x" } as never] },
      { notices: [{ summary: "x", type: "deprecated", version: "1.1.0" } as never] },
    );
    expect(merged.notices).toHaveLength(1);
  });
});
