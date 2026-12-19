/**
 * What the client remembers about its requests, so a later session can find them (SEP
 * sections 7 and 11): the acceptance tests it sent (the server returns them only while a
 * request waits for a check), the workaround it is relying on, the last status it saw,
 * and the daily count behind the submission cap. Nothing in it is sent
 * to the server, except a ticket, back to the server that issued it.
 */
import { readJsonFile, readLocked, withFileLock, writePrivateJson } from "./json-file.js";
import type { AcceptanceTest, Status, Target } from "./types.js";

export interface LedgerEntry {
  requestId: string;
  title: string;
  target?: Target;
  acceptanceTests?: AcceptanceTest[];
  /** The workaround this client uses until the request ships. */
  workaround?: string;
  status: Status;
  submittedAt: string;
  updatedAt: string;
  /** Set when the server says the change shipped and the workaround is no longer needed. */
  workaroundObsolete?: boolean;
  /** For a request filed without a signed-in principal: the ticket that reads it. A credential; never shown to the model. */
  ticket?: string;
  /** A digest of the target as named before redaction, to spot another request about it. */
  targetKey?: string;
  /** Identifies an exact retry of this request (kind, title, description, target). */
  fingerprint?: string;
  /** A duplicate only: the status of the request it was merged into, when last read. */
  originalStatus?: Status;
  /** The latest verdict on this request the server reported (this client's or another session's), or this client's own. */
  confirmed?: "pass" | "fail";
  /**
   * Recorded by a read that was not the requester collecting its answers (a replayed
   * submit's look at where the request stands): the next checkInbox() or checkTickets()
   * still reports it. Set false once one of those returns it, or the host reads it with
   * get() or list(); another replay, a duplicate check or a verification run leaves it.
   */
  unseen?: boolean;
  /** The server answered not_found for this request's ticket: checkTickets stops reading it. */
  unreadable?: boolean;
  /** Counted against the daily cap, so a replay never counts it again. */
  counted?: boolean;
  /** When the verdict in confirmed was given, so a delayed read never replaces a newer one. */
  confirmedAt?: string;
  /** Recorded from the inbox (adoptFromInbox), not filed through this ledger. */
  adopted?: boolean;
  /** onShipped has had this shipment (false: claimed or failed, to be offered again). */
  shipReported?: boolean;
  /** When a session claimed the shipment for onShipped ("" once released). */
  shipClaimedAt?: string;
  /** Which claim that was, so a session never reports one another session took over. */
  shipClaimId?: string;
}

export interface LedgerData {
  requests: Record<string, LedgerEntry>;
  /** Submissions per UTC day, for the client-side cap. */
  submissions: Record<string, number>;
  /**
   * A random key for this ledger's target digests (targetKey), so a private name cannot be
   * found by hashing guesses. Made on the first submission with a target; never changed.
   */
  salt?: string;
}

export interface Ledger {
  load(): LedgerData;
  save(data: LedgerData): void;
  /**
   * Optional: reads the ledger, lets fn change it, and saves it, with no other session's
   * save in between (FileLedger holds its lock throughout). Without it the client loads
   * and saves, and concurrent sessions may both report one shipment.
   */
  update?<T>(fn: (data: LedgerData) => T): T;
}

function empty(): LedgerData {
  return { requests: {}, submissions: {} };
}

export class MemoryLedger implements Ledger {
  private data: LedgerData = empty();
  load(): LedgerData {
    return structuredClone(this.data);
  }
  save(data: LedgerData): void {
    this.data = structuredClone(data);
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Whether a parsed file has a ledger's shape; one that does not is set aside, not replaced. */
function isLedger(raw: Record<string, unknown>): boolean {
  const { requests, submissions } = raw;
  if (requests !== undefined && !isRecord(requests)) return false;
  if (submissions !== undefined && !isRecord(submissions)) return false;
  return (
    Object.values((requests ?? {}) as Record<string, unknown>).every(isRecord) &&
    Object.values((submissions ?? {}) as Record<string, unknown>).every((n) => typeof n === "number" && Number.isFinite(n))
  );
}

function parse(raw: Record<string, unknown> | undefined): LedgerData {
  return {
    requests: (isRecord(raw?.["requests"]) ? raw["requests"] : {}) as LedgerData["requests"],
    submissions: (isRecord(raw?.["submissions"]) ? raw["submissions"] : {}) as LedgerData["submissions"],
    // Anything but a non-empty string is no salt (the plain digest), never a reason to set the file aside.
    ...(typeof raw?.["salt"] === "string" && raw["salt"] !== "" ? { salt: raw["salt"] } : {}),
  };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Applies what a session changed to what is on disk, so sessions sharing a ledger never
 * undo each other. base is the snapshot the session loaded, and saving is that snapshot
 * as the session is saving it:
 *
 * - a request field the session changed (it differs from base) takes the saved value;
 *   every other field keeps the value on disk, so a status, verdict or ticket another
 *   session recorded since is kept;
 * - a daily count adds the session's own submissions (saved less loaded) to the disk's;
 * - nothing is removed: an entry or field only on disk is kept.
 *
 * Without a base (a snapshot this ledger did not load), the saved fields win over the
 * disk's and a daily count is the larger of the two. No timestamps are compared, so the
 * client's clock and the server's never meet.
 */
export function mergeLedgers(disk: LedgerData, saving: LedgerData, base?: LedgerData): LedgerData {
  const requests: LedgerData["requests"] = { ...disk.requests };
  const put = (id: string, entry: LedgerEntry) =>
    Object.defineProperty(requests, id, { value: entry, enumerable: true, writable: true, configurable: true });
  for (const [id, entry] of Object.entries(saving.requests)) {
    const old = Object.hasOwn(disk.requests, id) ? disk.requests[id] : undefined;
    const loaded = base?.requests[id];
    const merged: Record<string, unknown> = { ...old };
    for (const [key, value] of Object.entries(entry)) {
      // undefined is an omitted field, as JSON would write it: the disk's value stays.
      if (value === undefined) continue;
      if (!old || !loaded || !same(value, (loaded as unknown as Record<string, unknown>)[key])) merged[key] = value;
    }
    put(id, merged as unknown as LedgerEntry);
  }
  const submissions: LedgerData["submissions"] = { ...disk.submissions };
  for (const [day, count] of Object.entries(saving.submissions)) {
    const onDisk = disk.submissions[day] ?? 0;
    submissions[day] = base ? onDisk + Math.max(0, count - (base.submissions[day] ?? 0)) : Math.max(count, onDisk);
  }
  // The first salt written stays: digests made with it must keep matching.
  const salt = disk.salt || saving.salt || undefined;
  return salt === undefined ? { requests, submissions } : { requests, submissions, salt };
}

/**
 * A ledger in one JSON file per server, for clients whose sessions come and go.
 *
 * The file is private to this account (0600). A missing file reads as empty. A file that
 * is not a ledger (not JSON, or the wrong shape) is renamed aside
 * (`<path>.unreadable-<time>-…`) and the ledger starts empty; any other failure throws
 * LedgerError and leaves the file alone. Loading needs only read access. A save takes a
 * lock file next to the ledger, reads the file again, applies only what this session
 * changed since it loaded that snapshot (see mergeLedgers), and replaces the file whole.
 */
export class FileLedger implements Ledger {
  /** Each snapshot this ledger handed out, as it was when loaded or last saved. */
  private readonly bases = new WeakMap<LedgerData, LedgerData>();

  constructor(private readonly path: string) {}

  load(): LedgerData {
    const data = parse(readJsonFile(this.path, isLedger));
    this.bases.set(data, structuredClone(data));
    return data;
  }

  save(data: LedgerData): void {
    withFileLock(this.path, (lock) => {
      const merged = mergeLedgers(parse(readLocked(this.path, isLedger)), data, this.bases.get(data));
      writePrivateJson(this.path, merged, lock);
    });
    // A later save of the same snapshot applies only what changed after this one.
    this.bases.set(data, structuredClone(data));
  }

  update<T>(fn: (data: LedgerData) => T): T {
    return withFileLock(this.path, (lock) => {
      const data = parse(readLocked(this.path, isLedger));
      const before = JSON.stringify(data);
      const out = fn(data);
      // Unchanged: nothing is written, so a read-only ledger still serves reads.
      if (JSON.stringify(data) !== before) writePrivateJson(this.path, data, lock);
      return out;
    });
  }
}
