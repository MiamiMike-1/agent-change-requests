/**
 * Reading and writing the client's ledger files. A ledger can hold anonymous tickets
 * (credentials) and workarounds, so files are private to the account that writes them,
 * a file that cannot be read is never silently replaced, and sessions sharing a file
 * take turns through a lock file.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** Thrown when a ledger file exists but cannot be read. The file is left as it is. */
export class LedgerReadError extends Error {
  constructor(
    readonly path: string,
    readonly cause: unknown,
  ) {
    super(`The ledger at ${path} could not be read, so it was not replaced: ${String((cause as Error)?.message ?? cause)}`);
    this.name = "LedgerReadError";
  }
}

/** A short sibling name for a file belonging to path, kept well under filename limits. */
function sibling(path: string, suffix: string): string {
  const tag = createHash("sha256").update(basename(path)).digest("hex").slice(0, 16);
  return join(dirname(path), `.${tag}.${suffix}`);
}

const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 30_000;

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Runs fn while holding `<dir>/.<hash>.lock`, created exclusively. Another session waits
 * up to five seconds; a lock older than thirty seconds is taken to be left by a session
 * that died, and removed. Reads and writes of a ledger are short, so a wait is rare.
 */
export function withFileLock<T>(path: string, fn: () => T): T {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = sibling(path, "lock");
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      closeSync(openSync(lock, "wx", 0o600));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw new LedgerReadError(path, error);
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { force: true });
      } catch {
        // Gone already: try again.
      }
      if (Date.now() > deadline) throw new LedgerReadError(path, new Error(`another session holds ${lock}`));
      sleep(25);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { force: true });
  }
}

function readText(path: string): string | undefined {
  try {
    if (!statSync(path).isFile()) throw new Error("not a regular file");
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw new LedgerReadError(path, error);
  }
}

/**
 * The parsed contents of a JSON file, or undefined when the file does not exist. Call it
 * under withFileLock. A regular file that is not valid JSON, not an object, or not the
 * shape valid accepts is renamed
 * aside, to `<path>.unreadable-<time>-<random>`, made private (0600), and undefined is
 * returned. Any other read failure (permissions, I/O, not a regular file) throws
 * LedgerReadError.
 */
export function readJsonFile(
  path: string,
  valid: (data: Record<string, unknown>) => boolean = () => true,
  now: () => Date = () => new Date(),
): Record<string, unknown> | undefined {
  const text = readText(path);
  if (text === undefined) return undefined;
  const parsed = parseObject(text);
  if (parsed && valid(parsed)) return parsed;
  const aside = `${path}.unreadable-${now().toISOString().replace(/[:.]/g, "-")}-${randomBytes(4).toString("hex")}`;
  try {
    renameSync(path, aside);
    // It may hold tickets, and a rename keeps the old file's mode.
    chmodSync(aside, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw new LedgerReadError(path, error);
  }
  return undefined;
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Writes data as JSON, readable and writable only by this account (0600; a folder it
 * creates is 0700). Call it under withFileLock. The data goes to a temporary sibling file,
 * renamed over the old one, so no reader sees a half-written file. Modes are ignored on
 * Windows.
 */
export function writePrivateJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = sibling(path, `${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    // The mode given at creation is narrowed by the umask, never widened; set it exactly.
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}
