/**
 * What the client remembers about its own requests, so a later session can find
 * them (SEP sections 7 and 11): the acceptance tests it sent (the server never returns
 * them), the workaround it is relying on, the last status it saw, and the daily count
 * behind the submission cap. Nothing in it is sent to the server.
 */
import { readJsonFile, withFileLock, writePrivateJson } from "./json-file.js";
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
  /** The client's own verdict, once it has re-run its tests. */
  confirmed?: "pass" | "fail";
}

export interface LedgerData {
  requests: Record<string, LedgerEntry>;
  /** Submissions per UTC day, for the client-side cap. */
  submissions: Record<string, number>;
}

export interface Ledger {
  load(): LedgerData;
  save(data: LedgerData): void;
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
  return Object.values((requests ?? {}) as Record<string, unknown>).every(isRecord);
}

function parse(raw: Record<string, unknown> | undefined): LedgerData {
  const submissions: LedgerData["submissions"] = {};
  for (const [day, count] of Object.entries(isRecord(raw?.["submissions"]) ? raw["submissions"] : {})) {
    if (typeof count === "number" && Number.isFinite(count)) submissions[day] = count;
  }
  return { requests: (isRecord(raw?.["requests"]) ? raw["requests"] : {}) as LedgerData["requests"], submissions };
}

/**
 * Merges what is on disk into what a session is saving, so a session that loaded before
 * another one saved does not drop the other's entries. Nothing is ever deleted from a
 * ledger, so an entry only on disk is kept. For an entry in both, the copy with the later
 * updatedAt wins (the saving session's on a tie), and fields only in the other copy (such
 * as a ticket) are kept. The daily count adds the saving session's own submissions (its
 * count less the count it loaded, base) to the count on disk; without a base it takes the
 * larger of the two.
 */
export function mergeLedgers(disk: LedgerData, saving: LedgerData, base?: LedgerData["submissions"]): LedgerData {
  const requests: LedgerData["requests"] = { ...disk.requests };
  for (const [id, entry] of Object.entries(saving.requests)) {
    const old = disk.requests[id];
    requests[id] = old && old.updatedAt > entry.updatedAt ? { ...entry, ...old } : { ...old, ...entry };
  }
  const submissions: LedgerData["submissions"] = { ...disk.submissions };
  for (const [day, count] of Object.entries(saving.submissions)) {
    const onDisk = disk.submissions[day] ?? 0;
    submissions[day] = base ? onDisk + Math.max(0, count - (base[day] ?? 0)) : Math.max(count, onDisk);
  }
  return { requests, submissions };
}

/**
 * A ledger in one JSON file per server, for clients whose sessions come and go.
 *
 * The file is private to this account (0600). A missing file reads as empty. A file that
 * is not valid JSON is renamed aside (`<path>.unreadable-<time>-…`) and the ledger starts
 * empty; any other read failure throws LedgerReadError rather than replacing the file.
 * Each save merges in what another session saved since this one loaded (see mergeLedgers),
 * and sessions take turns through a lock file next to the ledger, so the read, merge and
 * write of one save never interleave with another's.
 */
export class FileLedger implements Ledger {
  /** The daily counts as last loaded, so a save adds only this session's submissions. */
  private base: LedgerData["submissions"] = {};

  constructor(private readonly path: string) {}

  load(): LedgerData {
    const data = withFileLock(this.path, () => parse(readJsonFile(this.path, isLedger)));
    this.base = { ...data.submissions };
    return data;
  }

  save(data: LedgerData): void {
    withFileLock(this.path, () => {
      const merged = mergeLedgers(parse(readJsonFile(this.path, isLedger)), data, this.base);
      writePrivateJson(this.path, merged);
      this.base = { ...merged.submissions };
    });
  }
}
