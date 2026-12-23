/**
 * The extension as one web-standard request handler: (Request) => Promise<Response>.
 * It runs wherever fetch handlers do, such as Deno, Supabase Edge Functions,
 * Cloudflare Workers, Bun, and Node 18 or later, with no process to keep alive.
 * Each request gets its own server and a stateless transport, so all state is in the store.
 * It answers POST only: GET and DELETE get 405.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { advertisedRevision, installChangeRequests, subscribeOnce, type ChangeRequestsOptions, type InstalledChangeRequests } from "./middleware.js";
import { ChangeRequestService } from "./service.js";
import type { ChangeRequestStore } from "./store.js";
import { SPEC_VERSION } from "./types.js";
import { compareVersions } from "./versions.js";

export interface ChangeRequestsFetchOptions extends Omit<ChangeRequestsOptions, "store" | "service"> {
  /** Where requests are kept. A database store, since nothing in memory outlives a request. */
  store: ChangeRequestStore;
  /** The MCP server's name and version. Default: appName and "1.0.0". */
  serverInfo?: { name: string; version: string };
  /**
   * The server's instructions, which a client shows its model once per session. A
   * maintainers' endpoint passes specRevisionLine() here so that every caller sees the
   * extension's current revision (SEP section 1).
   */
  instructions?: string | ((context: { specVersion?: string }) => string | undefined);
  /**
   * For a maintainers' endpoint (SEP section 1): advertise as specVersion, in the
   * changes feed's currentVersion, and to instructions given as a function, only the
   * newest revision the changes feed holds, up to the one this package implements, so a
   * caller is never told of a revision before its entries can be read. The value is read
   * from the feed at most once per cacheMs (default 5000), and a call waits at most three
   * seconds for it; a failed or slow read keeps the last value. specVersion is left out
   * while no complete revision is known, and the changes feed shows no entry past the
   * advertised revision, so a relay reading it never gets part of a revision. The
   * feed's currentVersion is then worked out from the entries, and the currentVersion
   * option is not used. By default a revision counts as on the feed once one
   * of its entries is, which meets SEP section 1 only when a revision's entries are
   * published in one step and revisions are published in order. A publisher that writes them one at a time MUST pass read,
   * which returns the newest revision through which the feed is complete: every entry of
   * that revision and of every earlier one is on the feed. It is given the revision this
   * package implements, and a value past it is not advertised (the last value is kept).
   * Each request reads the feed under the revision it advertises, and a cursor from a
   * run under a higher ceiling than the current one is refused, so the caller starts again
   * rather than missing entries. The feedCeiling option is refused with this one.
   * Pass the returned specVersion to anonymousScorecard so that route advertises the same value.
   */
  advertisePublishedRevision?: boolean | { cacheMs?: number; read?: (upTo: string) => Promise<string | null> };
  /** Register the app's own tools on each request's server, after the extension is installed. */
  configure?: (server: McpServer, installed: InstalledChangeRequests) => void;
  /** The largest request body accepted, in bytes. Default 65536. Larger bodies get 413. */
  maxBodyBytes?: number;
  /**
   * Called before anything else. Return false to refuse the request with 429.
   * Use it for a per-address limit, which matters most when anonymous is on: the
   * shared anonymous cap bounds volume, but one caller can use it all. See rateLimiter.
   */
  allow?: (request: Request) => boolean | Promise<boolean>;
}

function refuse(status: number, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export interface RateLimiterOptions {
  /** Most requests one key may make per window. */
  limit: number;
  /** Window length in milliseconds. Default 60000. */
  windowMs?: number;
  /**
   * What to count by. Default: the first address in x-forwarded-for. Only trust that
   * header when your host sets it; otherwise pass your own key function.
   */
  key?: (request: Request) => string;
  now?: () => number;
}

/**
 * A fixed-window limiter kept in memory, for the allow option. On hosts that start
 * a fresh instance per request it limits little, so keep the store's caps as the backstop.
 */
export function rateLimiter(options: RateLimiterOptions): (request: Request) => boolean {
  const windowMs = options.windowMs ?? 60_000;
  const now = options.now ?? Date.now;
  const key = options.key ?? ((r: Request) => r.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown");
  const seen = new Map<string, { start: number; count: number }>();
  return (request) => {
    const t = now();
    if (seen.size > 10_000) for (const [k, v] of seen) if (t - v.start >= windowMs) seen.delete(k);
    const k = key(request);
    const entry = seen.get(k);
    if (!entry || t - entry.start >= windowMs) {
      seen.set(k, { start: t, count: 1 });
      return true;
    }
    entry.count += 1;
    return entry.count <= options.limit;
  };
}

/**
 * Returns the handler and the one service behind it. Use the service for the builder
 * side: listAll, transition, publishChange, and an UpstreamRelay.
 */
export function changeRequestsFetchHandler(options: ChangeRequestsFetchOptions): {
  handler: (request: Request) => Promise<Response>;
  service: ChangeRequestService;
  /**
   * The revision the handler advertises now (SEP section 1), for an anonymousScorecard
   * route. It is the last value a call to the handler read: a route answered before any
   * such call advertises none.
   */
  specVersion: () => string | undefined;
} {
  const {
    store,
    serverInfo,
    instructions,
    configure,
    maxBodyBytes = 65_536,
    allow,
    advertisePublishedRevision,
    ...rest
  } = options;
  const info = serverInfo ?? { name: options.appName, version: "1.0.0" };
  if (advertisePublishedRevision && typeof instructions === "string" && instructions.includes(SPEC_VERSION)) {
    // A fixed line would name the implemented revision while the feed still lacks it.
    throw new Error(
      "advertisePublishedRevision: pass instructions as a function of { specVersion }, such as ({ specVersion }) => specVersion && specRevisionLine({ revision: specVersion }), not a fixed line naming the revision.",
    );
  }
  if (advertisePublishedRevision && rest.feedCeiling !== undefined) {
    throw new Error("advertisePublishedRevision: leave feedCeiling out; the feed then shows no entry past the advertised revision.");
  }
  if (advertisePublishedRevision && rest.currentVersion !== undefined) {
    throw new Error(
      "advertisePublishedRevision: leave currentVersion out; the feed's currentVersion then follows the revision on it.",
    );
  }
  const advertiseOptions = typeof advertisePublishedRevision === "object" ? advertisePublishedRevision : {};
  const published: PublishedRevisionCache | undefined = advertisePublishedRevision
    ? publishedRevisionCache(
        async (): Promise<string | null> => {
          const found = advertiseOptions.read
            ? await advertiseOptions.read(SPEC_VERSION)
            : await service.publishedRevision(SPEC_VERSION, (v) => REVISION_FORMAT.test(v));
          // Never past the revision this package implements, whoever read it.
          if (found !== null && (!REVISION_FORMAT.test(found) || compareVersions(found, SPEC_VERSION) > 0)) {
            throw new Error(`advertisePublishedRevision: read returned ${JSON.stringify(found)}, not a revision up to ${SPEC_VERSION}.`);
          }
          return found;
        },
        advertiseOptions.cacheMs ?? 5000,
      )
    : undefined;
  const service: ChangeRequestService = new ChangeRequestService({
    ...rest,
    store,
    // With advertisePublishedRevision the feed shows no entry past the advertised revision,
    // and none while no complete revision is known, so its currentVersion (the newest entry
    // a caller's run holds) never names a revision still being published.
    ...(published
      ? { feedCeiling: () => published.value() ?? null, currentVersion: undefined }
      : { currentVersion: rest.currentVersion ?? info.version }),
  });
  // Subscribed now, so a status change made before the first request is published too.
  if (rest.publishEvent) subscribeOnce(service, rest.publishEvent);

  const handler = async (incoming: Request): Promise<Response> => {
    // Nothing is kept between requests, so there is no event stream to open with GET and
    // no session to end with DELETE. A GET stream would also never finish, which hangs
    // hosts that wait for the whole response.
    if (incoming.method !== "POST") return refuse(405, "Method not allowed.", { allow: "POST" });
    if (allow && !(await allow(incoming))) return refuse(429, "Too many requests. Try again later.");
    const declared = Number(incoming.headers.get("content-length") ?? 0);
    if (declared > maxBodyBytes) return refuse(413, "Request body too large.");
    // Read up to the limit and stop there: a body sent without Content-Length, or with a
    // false one, is not read in full before it is refused.
    const body = await readLimited(incoming.body, maxBodyBytes);
    if (body === undefined) return refuse(413, "Request body too large.");
    const request = new Request(incoming.url, { method: "POST", headers: incoming.headers, body });
    if (published) await published.refresh();
    const revision = published ? published.value() : advertisedRevision(rest);
    const text = typeof instructions === "function" ? instructions(revision ? { specVersion: revision } : {}) : instructions;
    const server = new McpServer(info, text ? { instructions: text } : undefined);
    const installed = installChangeRequests(server, {
      ...rest,
      // Read once for this request, so every part of the answer names the same revision.
      ...(published ? { specVersion: revision ?? "" } : {}),
      // With advertisePublishedRevision, a view whose feed, notice counts and reader place
      // all follow this request's revision, whatever another request reads meanwhile.
      service: published ? service.withFeedCeiling(revision ?? null) : service,
    });
    configure?.(server, installed);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(request);
  };
  const specVersion = (): string | undefined => (published ? published.value() : advertisedRevision(rest));
  return { handler, service, specVersion };
}

/** The feed's revision, read again once cacheMs has passed. A failed read keeps the last value. */
interface PublishedRevisionCache {
  value(): string | undefined;
  /** Reads the feed's revision again once cacheMs has passed. Each call does its own read. */
  refresh(): Promise<void>;
}

// The form of a revision (SEP section 1). Only such a version is advertised from the feed.
const REVISION_FORMAT = /^\d{4}\.\d{2}\.\d{2}(\.[1-9]\d*)?$/;

// How long a call waits for its read of the feed's revision before answering with the last one.
const READ_WAIT_MS = 3000;

// Only values are kept between calls, never a read in progress: some hosts (Cloudflare
// Workers) do not let one request wait on I/O another request started.
function publishedRevisionCache(read: () => Promise<string | null>, cacheMs: number): PublishedRevisionCache {
  let value: string | undefined;
  let readAt = -Infinity;
  let started = 0;
  // The newest read whose answer was used: an older read that answers later is not used.
  let accepted = 0;
  return {
    value: () => value,
    async refresh(): Promise<void> {
      if (Date.now() - readAt < cacheMs) return;
      const token = ++started;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<"late">((done) => {
        timer = setTimeout(() => done("late"), READ_WAIT_MS);
      });
      try {
        const next = await Promise.race([read(), late]);
        if (next !== "late" && token > accepted) {
          accepted = token;
          value = next ?? undefined;
          readAt = Date.now();
        }
      } catch {
        // Keep the last value: a feed that cannot be read now still held it. Try again
        // after cacheMs, not on every call.
        if (token > accepted) readAt = Date.now();
      } finally {
        clearTimeout(timer);
      }
      // A read that took too long also waits cacheMs before the next one.
      if (token > accepted && Date.now() - readAt >= cacheMs) readAt = Date.now();
    },
  };
}

export interface AnonymousScorecardOptions
  extends Pick<ChangeRequestsOptions, "appName" | "extensionId" | "extensionAliases" | "policyUri" | "changelogUri" | "specVersion"> {
  /** The service the host's own MCP route uses, so both answer from the same requests. */
  service: ChangeRequestService;
  /** The largest request body this route reads, in bytes. Default 65536. A larger one is passed to the host. */
  maxBodyBytes?: number;
  /**
   * How long one computed answer is reused, in milliseconds, so that anonymous traffic
   * does not cost a store read per call. Default 60000. 0 computes it on every call.
   * The answer's asOf says when it was computed (SEP section 13).
   */
  cacheMs?: number;
  /**
   * Also answer requests that carry an Authorization header. Default false: those go to
   * the host's own route, which knows the caller and adds their notice counts.
   */
  includeSignedIn?: boolean;
  /**
   * Told why the scorecard could not be computed. The reason never goes in the answer,
   * since anyone can ask. May be async; a rejection is caught.
   */
  onError?: (error: unknown) => unknown;
  /**
   * DNS rebinding protection, as on the SDK's transport. Pass the same values as your own
   * route: this answer is sent before your route's checks run. Giving either list turns
   * protection on unless enableDnsRebindingProtection is false.
   */
  allowedHosts?: string[];
  allowedOrigins?: string[];
  enableDnsRebindingProtection?: boolean;
  now?: () => number;
}

/** Calls a host's error callback, sync or async, so its failure never reaches the caller or goes unhandled. */
function tell(onError: AnonymousScorecardOptions["onError"], error: unknown): void {
  try {
    const result = onError?.(error);
    // Promise.resolve adopts any thenable, so an async logger that rejects is caught too.
    Promise.resolve(result).catch(() => undefined);
  } catch {
    // A failing logger must not change the answer.
  }
}

/** True for exactly one JSON media type, as the SDK's transport accepts. A list joined by a proxy is not. */
function isJsonMediaType(header: string | null): boolean {
  if (header === null || header.includes(",")) return false;
  return header.split(";")[0]!.trim().toLowerCase() === "application/json";
}

const SCORECARD_METHOD = "changeRequests/scorecard";

/** Reads at most limit bytes of a copy of the body, leaving the original unread. Undefined when larger. */
async function peekBody(request: Request, limit: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
  return readLimited(request.clone().body, limit);
}

/** The whole body, or undefined as soon as it passes limit bytes (the rest is not read). */
async function readLimited(stream: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const reader = stream?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        // Not awaited: a cancelled copy settles only once the host's own copy is read or cancelled too.
        reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/** True when the body is one JSON-RPC request (not a batch, not a notification) for the scorecard. */
function isScorecardCall(body: Uint8Array): boolean {
  let message: unknown;
  try {
    message = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return false;
  }
  if (typeof message !== "object" || message === null || Array.isArray(message)) return false;
  const m = message as Record<string, unknown>;
  const keysOk = Object.keys(m).every((k) => k === "jsonrpc" || k === "id" || k === "method" || k === "params");
  const paramsOk = m.params === undefined || (typeof m.params === "object" && m.params !== null && !Array.isArray(m.params));
  return keysOk && paramsOk && m.jsonrpc === "2.0" && m.method === SCORECARD_METHOD && (typeof m.id === "string" || Number.isSafeInteger(m.id));
}

/**
 * Answers changeRequests/scorecard for a server whose MCP endpoint signs in every caller.
 * SEP section 13 says the method needs no principal and a server SHOULD answer anonymous
 * callers; call the returned function first, before the credential check:
 *
 *   const scorecard = anonymousScorecard({ service, appName, extensionId });
 *   const answered = await scorecard(request);
 *   if (answered) return answered;
 *   // ...the credential check, then the MCP route as before.
 *
 * It answers only a POST whose body is one JSON-RPC request for that method, with no
 * Authorization header unless includeSignedIn is set, and returns null for everything else,
 * leaving the request unread for the host. The answer comes from the same middleware and
 * transport as the host's MCP route, so headers, params and _meta are checked and filled
 * in the same way; the caller is treated as anonymous, so it carries no inbox counts.
 * One answer is computed per cacheMs and shared by every caller of this function, so
 * build one per logical server: a host that serves several tenants from one service
 * makes one per tenant. Rate limits are the host's to add, as for any open route, and so
 * are response headers such as CORS: the answer does not pass through the host's own
 * route. Pass the route's DNS rebinding settings. The answer is always stateless JSON, so
 * it matches a host route in that mode; an SSE or session host differs in framing only.
 */
export function anonymousScorecard(options: AnonymousScorecardOptions): (request: Request) => Promise<Response | null> {
  const { service, maxBodyBytes = 65_536, includeSignedIn = false, now = Date.now } = options;
  const cacheMs = typeof options.cacheMs === "number" && Number.isFinite(options.cacheMs) && options.cacheMs >= 0 ? options.cacheMs : 60_000;

  type Computed = { scorecard: Awaited<ReturnType<ChangeRequestService["serverScorecard"]>>; notices: Awaited<ReturnType<ChangeRequestService["notices"]>> };
  const unavailable = () => new McpError(-32603, "The scorecard is not available right now.");
  // One finished answer, dated when it finished, and at most one read in flight.
  let cached: { at: number; value: Computed } | undefined;
  let inflight: { at: number; value: Promise<Computed> } | undefined;
  // A read older than this no longer holds callers back, so one stuck read cannot block the route.
  const stuckMs = Math.max(cacheMs, 30_000);
  const read = async (): Promise<Computed> => {
    let scorecard: Computed["scorecard"];
    try {
      scorecard = await service.serverScorecard();
    } catch (error) {
      tell(options.onError, error);
      // A store's error text can name hosts or accounts: anyone can call this route.
      throw unavailable();
    }
    // As on the host's route, counts that cannot be read are left out, not an error.
    let notices: Computed["notices"] = { updates: 0, unconfirmed: 0, changes: 0 };
    try {
      notices = await service.notices(null);
    } catch (error) {
      tell(options.onError, error);
    }
    return { scorecard, notices };
  };
  const compute = async (): Promise<Computed> => {
    try {
      const t = now();
      if (cached && cacheMs > 0 && t >= cached.at && t - cached.at < cacheMs) return cached.value;
      if (!inflight || !(t >= inflight.at && t - inflight.at < stuckMs)) {
        const entry: { at: number; value: Promise<Computed> } = { at: t, value: undefined as never };
        entry.value = (async () => {
          try {
            const value = await read();
            // A read overtaken by a newer one (after stuckMs) answers its own callers but
            // does not replace the newer one's cache.
            if (inflight === entry) {
              try {
                cached = { at: now(), value };
              } catch {
                cached = undefined;
              }
            }
            return value;
          } finally {
            // Cleared before the promise settles, so a failure is never handed to a later call.
            if (inflight === entry) inflight = undefined;
          }
        })();
        inflight = entry;
      }
      return await inflight.value;
    } catch (error) {
      if (error instanceof McpError) throw error;
      // Anything else, such as a host's clock that throws, gets the same fixed answer.
      tell(options.onError, error);
      throw unavailable();
    }
  };
  // The service the middleware sees for one request: the same instance for everything
  // else, with both anonymous reads taken from one computed answer, even when cacheMs is 0.
  const viewFor = (): ChangeRequestService => {
    let answer: Promise<Computed> | undefined;
    const once = () => (answer ??= compute());
    const serverScorecard = async () => structuredClone((await once()).scorecard);
    const notices = async (principal: string | null | undefined, opts?: { quiet?: boolean }) =>
      principal == null ? { ...(await once()).notices } : service.notices(principal, opts);
    // Writes stay on this view, so nothing done for one anonymous call changes the host's service.
    const own = new Map<PropertyKey, unknown>([
      ["serverScorecard", serverScorecard],
      ["notices", notices],
    ]);
    const bound = new Map<PropertyKey, unknown>();
    return new Proxy(service, {
      get(target, prop) {
        if (own.has(prop)) return own.get(prop);
        // Read on the instance itself, so getters and methods that use #private fields work.
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== "function" || prop === "constructor") return value;
        if (!bound.has(prop)) bound.set(prop, (value as (...a: unknown[]) => unknown).bind(target));
        return bound.get(prop);
      },
      set(_target, prop, value) {
        own.set(prop, value);
        return true;
      },
      has(target, prop) {
        return own.has(prop) || prop in target;
      },
    });
  };

  const install: Omit<ChangeRequestsOptions, "service"> = {
    appName: options.appName,
    extensionId: options.extensionId,
    getPrincipal: () => null,
    legacyTools: false,
    noticeOnAllTools: false,
    discover: false,
  };
  if (options.extensionAliases?.length) install.extensionAliases = options.extensionAliases;
  if (options.policyUri) install.policyUri = options.policyUri;
  if (options.changelogUri) install.changelogUri = options.changelogUri;
  // A maintainers' endpoint passes the same revision its own route advertises (SEP section 1).
  if (options.specVersion !== undefined) install.specVersion = options.specVersion;

  return async (incoming) => {
    if (incoming.method !== "POST" || incoming.bodyUsed) return null;
    if (!includeSignedIn && incoming.headers.has("authorization")) return null;
    // Only a JSON body can be a scorecard call; anything else goes to the host unread.
    if (!isJsonMediaType(incoming.headers.get("content-type"))) return null;
    const declared = Number(incoming.headers.get("content-length") ?? 0);
    if (declared > maxBodyBytes) return null;
    let body: Uint8Array | undefined;
    try {
      body = await peekBody(incoming, maxBodyBytes);
    } catch {
      // The body could not be read, for example an upload the client gave up on: the host decides.
      return null;
    }
    if (!body || !isScorecardCall(body)) return null;

    const request = new Request(incoming.url, { method: "POST", headers: incoming.headers, body: body.buffer as ArrayBuffer });
    const server = new McpServer({ name: options.appName, version: "1.0.0" });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      ...(options.allowedHosts ? { allowedHosts: options.allowedHosts } : {}),
      ...(options.allowedOrigins ? { allowedOrigins: options.allowedOrigins } : {}),
      // An allowlist given without the switch is meant to apply, so it turns protection on.
      enableDnsRebindingProtection:
        options.enableDnsRebindingProtection ?? Boolean(options.allowedHosts?.length || options.allowedOrigins?.length),
    });
    try {
      installChangeRequests(server, { ...install, service: viewFor() });
      await server.connect(transport);
    } catch (error) {
      // The route could not be built: leave the request to the host rather than fail it here.
      tell(options.onError, error);
      return null;
    }
    try {
      return await transport.handleRequest(request);
    } finally {
      await server.close().catch(() => undefined);
    }
  };
}
