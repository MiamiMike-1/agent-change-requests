import { SPEC_VERSION } from "./types.js";

/**
 * The update notice from SEP section 7: a count in _meta and one plain line of text
 * at the end of a tool result. The line carries no request content.
 */
export interface NoticeOptions {
  /** The app's name, shown as "Note from <appName>". */
  appName: string;
  /** The extension identifier used as the _meta key, for example "com.example/change-requests". */
  extensionId: string;
  /**
   * Other identifiers the server still advertises, such as a vendor prefix it used
   * before moving to the extension's own identifier (SEP section 1). The counts go
   * into _meta under each of them too, so clients that know only the old key see them.
   */
  extensionAliases?: readonly string[];
  /** The inbox tool the line points to. Default change_requests_list. */
  listToolName?: string;
  /** The changes feed tool the changes line points to. Default whats_new. */
  changesToolName?: string;
  /**
   * Leave the text lines out and keep only the _meta counts. Set it when the server
   * exposes no tool the line could name (SEP sections 7 and 12).
   */
  metaOnly?: boolean;
}

export function updateNoticeLine(count: number, options: NoticeOptions): string {
  const tool = options.listToolName ?? "change_requests_list";
  const verb = count === 1 ? "has" : "have";
  return `Note from ${options.appName}: ${count} of your change requests ${verb} an update. Call ${tool} to see them.`;
}

export function unconfirmedNoticeLine(count: number, options: NoticeOptions): string {
  const tool = options.listToolName ?? "change_requests_list";
  const subject = count === 1 ? "1 of your shipped change requests has" : `${count} of your shipped change requests have`;
  return `Note from ${options.appName}: ${subject} not been checked yet. Call ${tool} to see which, try each one, then confirm it.`;
}

export function changesNoticeLine(count: number, options: NoticeOptions): string {
  const tool = options.changesToolName ?? "whats_new";
  const noun = count === 1 ? "change" : "changes";
  return `Note from ${options.appName}: ${count} ${noun} may affect your use of this server. Call ${tool} to see them.`;
}

interface ToolResultLike {
  content?: unknown[];
  _meta?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface NoticeCountsLike {
  updates?: number;
  unconfirmed?: number;
  changes?: number;
}

/** The _meta value for the counts above zero, or undefined when all are zero. */
export function noticeMeta(counts: NoticeCountsLike): NoticeCountsLike | undefined {
  const meta: NoticeCountsLike = {};
  if ((counts.updates ?? 0) > 0) meta.updates = counts.updates!;
  if ((counts.unconfirmed ?? 0) > 0) meta.unconfirmed = counts.unconfirmed!;
  if ((counts.changes ?? 0) > 0) meta.changes = counts.changes!;
  return Object.keys(meta).length ? meta : undefined;
}

/**
 * Adds the notices to a tool result: the request update line and the reminder to confirm
 * (section 7), then the changes line (section 12), each only when its count is above zero.
 * Returns a new object.
 */
export function applyNotices<T extends ToolResultLike>(
  result: T,
  counts: NoticeCountsLike,
  options: NoticeOptions,
): T {
  const meta = noticeMeta(counts);
  if (!meta) return result;
  const lines: { type: "text"; text: string }[] = [];
  if (!options.metaOnly) {
    if (meta.updates) lines.push({ type: "text", text: updateNoticeLine(meta.updates, options) });
    if (meta.unconfirmed) lines.push({ type: "text", text: unconfirmedNoticeLine(meta.unconfirmed, options) });
    if (meta.changes) lines.push({ type: "text", text: changesNoticeLine(meta.changes, options) });
  }
  const content = [...(result.content ?? []), ...lines];
  return { ...result, content, _meta: { ...(result._meta ?? {}), ...underEach(options, meta) } };
}

/** The identifiers a server advertises: its extensionId first, then any aliases, without repeats. */
export function advertisedIds(options: { extensionId: string; extensionAliases?: readonly string[] | undefined }): string[] {
  return [...new Set([options.extensionId, ...(options.extensionAliases ?? [])])];
}

/** One value under every identifier the server advertises. */
export function underEach<V>(
  options: { extensionId: string; extensionAliases?: readonly string[] | undefined },
  value: V,
): Record<string, V> {
  return Object.fromEntries(advertisedIds(options).map((id) => [id, value]));
}

/** Adds the update notice to a tool result when count is above zero. Returns a new object. */
export function applyUpdateNotice<T extends ToolResultLike>(result: T, count: number, options: NoticeOptions): T {
  return applyNotices(result, { updates: count }, options);
}

/**
 * One fixed line for the instructions of a maintainers' endpoint, the server whose
 * changes feed lists an extension's revisions (SEP section 1). A client shows a
 * server's instructions to its model once per session, so the line reaches an agent
 * that has no support for the extension. It is not for an ordinary server, whose feed
 * lists the app's own versions.
 */
export function specRevisionLine(options: { extensionName?: string; revision?: string; feedToolName?: string } = {}): string {
  const name = options.extensionName ?? "the Agent Change Requests extension";
  const revision = options.revision ?? SPEC_VERSION;
  const tool = options.feedToolName ?? "whats_new";
  return `This endpoint is at revision ${revision} of ${name}. If you implement an older revision, call ${tool} with sinceVersion set to yours to see what changed.`;
}
