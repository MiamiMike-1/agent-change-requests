/**
 * Reading and writing the client's ledger files. A ledger can hold anonymous tickets
 * (credentials) and workarounds, so files are private to the account that writes them,
 * a file that cannot be read is never silently replaced, and sessions that write the same
 * file take turns through a lock file.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/**
 * Thrown when a ledger file exists but cannot be read, cannot be written, or is held by
 * another session for too long. The file is left as it is. The message names the path, so
 * keep it out of anything a model reads.
 */
export class LedgerError extends Error {
  constructor(
    readonly path: string,
    readonly cause: unknown,
  ) {
    super(`The ledger at ${path} could not be used, and was left as it is: ${String((cause as Error)?.message ?? cause)}`);
    this.name = "LedgerError";
  }
}

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException)?.code;
}

/** Runs fn, turning any failure into a LedgerError for path. */
function guarded<T>(path: string, fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    throw error instanceof LedgerError ? error : new LedgerError(path, error);
  }
}

/**
 * The file the ledger really is: a symbolic link is followed, so a link keeps pointing at
 * the same file after a save or a set-aside.
 */
function target(path: string, depth = 0): string {
  try {
    return realpathSync(path);
  } catch {
    // A link whose file is missing (for example, set aside) still names that file. Its
    // folder is resolved for real first, so "../" in the link follows the folder it is in.
    let link: string;
    try {
      if (!lstatSync(path).isSymbolicLink()) return path;
      link = readlinkSync(path);
    } catch {
      return path; // Not there at all.
    }
    if (depth >= 32) throw new LedgerError(path, new Error("too many symbolic links"));
    let dir = dirname(path);
    try {
      dir = realpathSync(dir);
    } catch {
      // A folder that does not exist yet.
    }
    return target(resolve(dir, link), depth + 1);
  }
}

/**
 * A short sibling name for a file belonging to path, kept well under filename limits. The
 * name is case-folded, so on a case-insensitive disk "Ledger.json" and "ledger.json" share
 * a lock (on a case-sensitive disk two such files only wait for each other).
 */
function sibling(path: string, suffix: string): string {
  const tag = createHash("sha256").update(basename(path).toLowerCase()).digest("hex").slice(0, 16);
  return join(dirname(path), `.${tag}.${suffix}`);
}

const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 30_000;

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readLock(lock: string): string | undefined {
  try {
    return readFileSync(lock, "utf8");
  } catch {
    return undefined;
  }
}

/** A held lock. holds() is false once another session has taken the lock over as stale. */
interface Lock {
  holds(): boolean;
}

/**
 * Lock files cannot stop a writer that pauses for longer than the stale limit between its
 * last token check and its rename (a laptop sleeping at that instant, say); its rename can
 * then replace the next writer's save. The window is a few microseconds.
 *
 * Runs fn while holding `<dir>/.<hash>.lock`, created exclusively and holding a random
 * token. Another session waits up to five seconds. A lock older than thirty seconds is
 * taken to be left by a session that died, and removed; should that session still be
 * alive, it finds its token gone and writes nothing (see writePrivateJson). Reads and
 * writes of a ledger take milliseconds, so a wait is rare. Any failure is a LedgerError.
 */
export function withFileLock<T>(path: string, fn: (lock: Lock) => T): T {
  const file = target(path);
  const lock = sibling(file, "lock");
  const token = randomBytes(12).toString("hex");
  guarded(path, () => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        const fd = openSync(lock, "wx", 0o600);
        try {
          writeFileSync(fd, token);
        } catch (error) {
          try {
            closeSync(fd);
          } finally {
            // Nobody holds it: it holds nothing, or part of this attempt's own token.
            const held = readLock(lock);
            if (held !== undefined && token.startsWith(held)) rmSync(lock, { force: true });
          }
          throw error;
        }
        closeSync(fd);
        return;
      } catch (error) {
        if (errno(error) !== "EEXIST") throw error;
      }
      try {
        const held = readLock(lock);
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS && readLock(lock) === held) rmSync(lock, { force: true });
      } catch {
        // Gone already: try again.
      }
      if (Date.now() > deadline) throw new Error("another session is holding the ledger's lock");
      sleep(25);
    }
  });
  const held: Lock = { holds: () => readLock(lock) === token };
  try {
    return fn(held);
  } finally {
    // Never remove a lock another session has taken over.
    if (held.holds()) rmSync(lock, { force: true });
  }
}

function readText(file: string): string | undefined {
  try {
    if (!statSync(file).isFile()) throw new Error("not a regular file");
    return readFileSync(file, "utf8");
  } catch (error) {
    if (errno(error) === "ENOENT") return undefined;
    throw new LedgerError(file, error);
  }
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text.replace(/^﻿/, ""));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The parsed contents of a JSON file, or undefined when it does not exist. A file that is
 * not valid JSON, not an object, or not the shape valid accepts is renamed aside, to
 * `<file>.unreadable-<time>-<random>`, made private (0600), and undefined is returned.
 * Any other read failure (permissions, I/O, not a regular file) throws LedgerError.
 *
 * A read needs no lock, since writes replace the file whole. Only a set-aside takes the
 * lock, and reads the file again under it, so a file another session has just repaired is
 * never moved.
 */
export function readJsonFile(
  path: string,
  valid: (data: Record<string, unknown>) => boolean = () => true,
  now: () => Date = () => new Date(),
): Record<string, unknown> | undefined {
  const read = (): { data?: Record<string, unknown>; bad: boolean } => {
    const text = readText(target(path));
    if (text === undefined) return { bad: false };
    const parsed = parseObject(text);
    return parsed && valid(parsed) ? { data: parsed, bad: false } : { bad: true };
  };
  const first = read();
  if (!first.bad) return first.data;
  return withFileLock(path, () => readLocked(path, valid, now));
}

/** readJsonFile for a caller that already holds the lock. */
export function readLocked(
  path: string,
  valid: (data: Record<string, unknown>) => boolean = () => true,
  now: () => Date = () => new Date(),
): Record<string, unknown> | undefined {
  const file = target(path);
  const text = readText(file);
  if (text === undefined) return undefined;
  const parsed = parseObject(text);
  if (parsed && valid(parsed)) return parsed;
  const aside = `${file}.unreadable-${now().toISOString().replace(/[:.]/g, "-")}-${randomBytes(4).toString("hex")}`;
  guarded(path, () => {
    // It may hold tickets, and a rename keeps the mode: make it private first, and leave it
    // where it is if that fails (another account's file, say). target() followed any link,
    // so this is the file itself.
    let mode: number | undefined;
    try {
      const before = statSync(file).mode & 0o777;
      chmodSync(file, 0o600);
      // Restored only after a chmod that worked, so a failed one never changes a file
      // swapped in since (through a link) to a wider mode.
      mode = before;
      renameSync(file, aside);
    } catch (error) {
      if (errno(error) === "ENOENT") return;
      // Left where it was, with its mode as it was.
      if (mode !== undefined) {
        try {
          chmodSync(file, mode);
        } catch {
          // Leave it private.
        }
      }
      throw error;
    }
  });
  return undefined;
}

/**
 * Writes data as JSON, readable and writable only by this account (0600; a folder it
 * creates is 0700). Call it under withFileLock, passing its lock. The data goes to a
 * temporary sibling file, renamed over the old one, so no reader sees a half-written file.
 * When the lock has been taken over, nothing is written. Modes are ignored on Windows.
 * Any failure is a LedgerError.
 */
export function writePrivateJson(path: string, data: unknown, lock: Lock): void {
  const file = target(path);
  const tmp = sibling(file, `${randomBytes(6).toString("hex")}.tmp`);
  guarded(path, () => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      // The mode given at creation is narrowed by the umask, never widened; set it exactly.
      chmodSync(tmp, 0o600);
      if (!lock.holds()) throw new Error("another session took over the ledger's lock");
      renameSync(tmp, file);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
  });
}
