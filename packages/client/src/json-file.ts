/**
 * Reading and writing the client's ledger files. A ledger can hold anonymous tickets
 * (credentials) and workarounds, so files are private to the account that writes them,
 * and a file that cannot be read is never silently replaced.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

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

/**
 * The parsed contents of a JSON file, or undefined when the file does not exist.
 * A file that is not valid JSON (or not an object) is renamed aside, to
 * `<path>.unreadable-<time>-<pid>-<random>`, so its contents are kept, and undefined is returned.
 * Any other read failure (permissions, I/O) throws LedgerReadError.
 */
export function readJsonFile(path: string, now: () => Date = () => new Date()): Record<string, unknown> | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw new LedgerReadError(path, error);
  }
  const parsed = parseObject(text);
  if (parsed) return parsed;
  // Another session may have set the bad file aside and saved a good one since this read.
  // Look once more, so a good ledger is never the one moved aside.
  let again: string;
  try {
    again = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw new LedgerReadError(path, error);
  }
  const now2 = parseObject(again);
  if (now2) return now2;
  const aside = `${path}.unreadable-${now().toISOString().replace(/[:.]/g, "-")}-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    renameSync(path, aside);
  } catch (error) {
    // Another session set it aside first; only a file still there is a reason to stop.
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw new LedgerReadError(path, error);
  }
  return undefined;
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Writes data as JSON, readable and writable only by this account (0600; a folder it
 * creates is 0700). Each write goes to its own temporary file, renamed over the old one,
 * so two writers never share a half-written file. Modes are ignored on Windows.
 */
export function writePrivateJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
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
