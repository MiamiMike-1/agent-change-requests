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
import { installChangeRequests, type ChangeRequestsOptions, type InstalledChangeRequests } from "./middleware.js";
import { ChangeRequestService } from "./service.js";
import type { ChangeRequestStore } from "./store.js";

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
  instructions?: string;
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
} {
  const { store, serverInfo, instructions, configure, maxBodyBytes = 65_536, allow, ...rest } = options;
  const info = serverInfo ?? { name: options.appName, version: "1.0.0" };
  const service = new ChangeRequestService({ ...rest, store, currentVersion: rest.currentVersion ?? info.version });

  const handler = async (incoming: Request): Promise<Response> => {
    // Nothing is kept between requests, so there is no event stream to open with GET and
    // no session to end with DELETE. A GET stream would also never finish, which hangs
    // hosts that wait for the whole response.
    if (incoming.method !== "POST") return refuse(405, "Method not allowed.", { allow: "POST" });
    if (allow && !(await allow(incoming))) return refuse(429, "Too many requests. Try again later.");
    const declared = Number(incoming.headers.get("content-length") ?? 0);
    if (declared > maxBodyBytes) return refuse(413, "Request body too large.");
    const body = await incoming.arrayBuffer();
    if (body.byteLength > maxBodyBytes) return refuse(413, "Request body too large.");
    const request = new Request(incoming.url, { method: "POST", headers: incoming.headers, body });
    const server = new McpServer(info, instructions ? { instructions } : undefined);
    const installed = installChangeRequests(server, { ...rest, service });
    configure?.(server, installed);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(request);
  };
  return { handler, service };
}

export interface AnonymousScorecardOptions
  extends Pick<ChangeRequestsOptions, "appName" | "extensionId" | "extensionAliases" | "policyUri" | "changelogUri"> {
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
  /** Told why the scorecard could not be computed. The reason never goes in the answer, since anyone can ask. */
  onError?: (error: unknown) => void;
  now?: () => number;
}

const SCORECARD_METHOD = "changeRequests/scorecard";

/** Reads at most limit bytes of a copy of the body, leaving the original unread. Undefined when larger. */
async function peekBody(request: Request, limit: number): Promise<Uint8Array | undefined> {
  const reader = request.clone().body?.getReader();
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
  return keysOk && m.jsonrpc === "2.0" && m.method === SCORECARD_METHOD && (typeof m.id === "string" || Number.isSafeInteger(m.id));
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
 * One answer is computed per cacheMs and shared. Rate limits are the host's to add, as
 * for any open route.
 */
export function anonymousScorecard(options: AnonymousScorecardOptions): (request: Request) => Promise<Response | null> {
  const { service, maxBodyBytes = 65_536, includeSignedIn = false, now = Date.now } = options;
  const cacheMs = typeof options.cacheMs === "number" && Number.isFinite(options.cacheMs) && options.cacheMs >= 0 ? options.cacheMs : 60_000;

  type Computed = { scorecard: Awaited<ReturnType<ChangeRequestService["serverScorecard"]>>; notices: Awaited<ReturnType<ChangeRequestService["notices"]>> };
  let cached: { at: number; value: Promise<Computed> } | undefined;
  const compute = (): Promise<Computed> => {
    const t = now();
    if (cached && cacheMs > 0 && t >= cached.at && t - cached.at < cacheMs) return cached.value;
    const value = (async () => {
      try {
        return { scorecard: await service.serverScorecard(), notices: await service.notices(null) };
      } catch (error) {
        try {
          options.onError?.(error);
        } catch {
          // A failing logger must not change the answer.
        }
        // A store's error text can name hosts or accounts: anyone can call this route.
        throw new McpError(-32603, "The scorecard is not available right now.");
      }
    })();
    cached = { at: t, value };
    // A failure is not reused: the next call tries again.
    value.catch(() => {
      if (cached?.value === value) cached = undefined;
    });
    return value;
  };
  // The service the middleware sees: the same one, with the two anonymous reads shared.
  const view = Object.create(service) as ChangeRequestService;
  view.serverScorecard = async () => structuredClone((await compute()).scorecard);
  view.notices = async (principal) => (principal == null ? { ...(await compute()).notices } : service.notices(principal));

  const install: ChangeRequestsOptions = {
    appName: options.appName,
    extensionId: options.extensionId,
    service: view,
    getPrincipal: () => null,
    legacyTools: false,
    noticeOnAllTools: false,
    discover: false,
  };
  if (options.extensionAliases?.length) install.extensionAliases = options.extensionAliases;
  if (options.policyUri) install.policyUri = options.policyUri;
  if (options.changelogUri) install.changelogUri = options.changelogUri;

  return async (incoming) => {
    if (incoming.method !== "POST" || incoming.bodyUsed) return null;
    if (!includeSignedIn && incoming.headers.has("authorization")) return null;
    // Only a JSON body can be a scorecard call; anything else goes to the host unread.
    const type = incoming.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (type !== "application/json") return null;
    const declared = Number(incoming.headers.get("content-length") ?? 0);
    if (declared > maxBodyBytes) return null;
    const body = await peekBody(incoming, maxBodyBytes);
    if (!body || !isScorecardCall(body)) return null;

    const request = new Request(incoming.url, { method: "POST", headers: incoming.headers, body: body.buffer as ArrayBuffer });
    const server = new McpServer({ name: options.appName, version: "1.0.0" });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    try {
      installChangeRequests(server, install);
      await server.connect(transport);
    } catch (error) {
      // The route could not be built, for example from a service the view cannot stand in
      // for: leave the request to the host rather than fail it here.
      try {
        options.onError?.(error);
      } catch {
        // ignored
      }
      return null;
    }
    try {
      return await transport.handleRequest(request);
    } finally {
      await server.close().catch(() => undefined);
    }
  };
}
