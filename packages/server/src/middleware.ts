/**
 * Protocol middleware for McpServer from @modelcontextprotocol/sdk.
 *
 * installChangeRequests() adds the extension to an existing server in one call:
 * - advertises it under capabilities.extensions (SEP section 1),
 * - answers changeRequests/submit, /get, /list, /withdraw, /confirm, and /changes (section 2),
 * - accepts anonymous callers with tickets, when turned on (section 3),
 * - stores requests in SQLite (or any ChangeRequestStore), with idempotency keys,
 * - keeps the principal-scoped inbox and puts the update notice on every tool result (section 7),
 * - keeps the changes feed and its notice (section 12),
 * - publishes changeRequest.updated on every status change, through the server's
 *   Events implementation (section 8),
 * - keeps the change_requests_* tools for clients that do not implement the extension,
 *   and hides the submit tool from clients that do (Backward Compatibility).
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpError, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { isChangeRequestError } from "./errors.js";
import { registerChangeRequestTools, withUpdateNotice, type CallInfo, type McpAdapterOptions } from "./mcp.js";
import { advertisedIds, noticeMeta, underEach } from "./notice.js";
import { ChangeRequestService, type ServiceOptions } from "./service.js";
import { SqliteStore } from "./sqlite.js";
import type { ChangeRequestStore } from "./store.js";
import { SPEC_VERSION, STATUSES, type Kind, type StatusObject } from "./types.js";

/** The per-request _meta key a client uses to advertise extensions (SEP section 1). */
export const CLIENT_CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";

/** The event type name from SEP section 8. */
export const CHANGE_REQUEST_UPDATED = "changeRequest.updated";

/** The MCP method a client calls to learn a server's versions and capabilities. */
export const DISCOVER_METHOD = "server/discover";

/** How long a client may treat the server/discover answer as fresh, by default. */
export const DISCOVER_TTL_MS = 300_000;

/** Where a request names its protocol version (MCP 2026-07-28). */
export const PROTOCOL_VERSION_META_KEY = "io.modelcontextprotocol/protocolVersion";

/** MCP's error code for a protocol version the server does not support. */
export const UNSUPPORTED_PROTOCOL_VERSION = -32022;

/** Where a discovery result names the server (MCP's server/discover). */
export const SERVER_INFO_META_KEY = "io.modelcontextprotocol/serverInfo";

export const METHODS = {
  submit: "changeRequests/submit",
  get: "changeRequests/get",
  list: "changeRequests/list",
  withdraw: "changeRequests/withdraw",
  confirm: "changeRequests/confirm",
  changes: "changeRequests/changes",
  scorecard: "changeRequests/scorecard",
} as const;

/** The server settings object from SEP section 1. */
export interface ServerExtensionSettings {
  kinds: Kind[];
  acceptanceTests: boolean;
  events: boolean;
  anonymous: boolean;
  policyUri?: string;
  changelogUri?: string;
  changes: boolean;
  /**
   * The revision of the extension the server implements. Left out only by a maintainers'
   * endpoint whose changes feed holds no revision yet (`specVersion` option).
   */
  specVersion?: string;
}

/** One changeRequest.updated event, for the server's Events implementation to deliver. */
export interface StatusEvent {
  type: typeof CHANGE_REQUEST_UPDATED;
  /** Deliver only to subscriptions this principal holds. */
  principal: string;
  requestId: string;
  /** The status object from SEP section 6. */
  payload: StatusObject;
  at: string;
}

/**
 * The event type to list in events/list (SEP-3415), with the status object as its
 * payload schema and an optional requestId filter.
 */
export const changeRequestUpdatedEventType = {
  name: CHANGE_REQUEST_UPDATED,
  description: "A change request you submitted changed status.",
  inputSchema: {
    type: "object",
    properties: { requestId: { type: "string", description: "Only this request." } },
  },
  payloadSchema: {
    type: "object",
    properties: {
      requestId: { type: "string" },
      status: { type: "string", enum: [...STATUSES] },
      updatedAt: { type: "string" },
      demand: { type: "integer" },
      message: { type: "string" },
      resolution: { type: "object" },
      confirmation: { type: "object" },
    },
    required: ["requestId", "status", "updatedAt", "demand"],
  },
} as const;

export interface ChangeRequestsOptions extends Omit<ServiceOptions, "store"> {
  /** The app's name, used in tool descriptions and the notice line. */
  appName: string;
  /** The identifier to advertise, e.g. "com.example/change-requests". The extension's own is "org.agentchangerequests/change-requests"; a server already on its own prefix may keep it while its clients move. */
  extensionId: string;
  /**
   * Identifiers to keep advertising alongside extensionId while clients move, such as the
   * vendor prefix a server used before "org.agentchangerequests/change-requests" (SEP
   * section 1). The settings object, the notice counts and specVersion appear under each,
   * and a client that advertises any of them counts as supporting the extension. There is
   * no deadline to drop one. Do not add a prefix the server never advertised.
   */
  extensionAliases?: readonly string[];
  /**
   * The revision advertised as specVersion in the settings object and in _meta. Default:
   * the revision this package implements (SPEC_VERSION). A maintainers' endpoint, whose
   * changes feed lists the extension's revisions, advertises only a revision its feed
   * already holds (SEP section 1): changeRequestsFetchHandler's advertisePublishedRevision
   * does that, on a new server for each request. A function is read for _meta on every
   * result, but the settings object takes its value when the extension is installed, so a
   * long-lived server should pass a fixed string. An empty value leaves specVersion out.
   */
  specVersion?: string | (() => string | undefined);
  /**
   * The scope changeRequests/changes reads in: the feed ceiling of this request, set by
   * changeRequestsFetchHandler's advertisePublishedRevision so the feed matches the
   * revision the request advertises. Leave it out otherwise.
   */
  changesScope?: { ceiling?: string | null };
  /** The authenticated user or account for a call, or null. Never a session id or an OAuth client id. */
  getPrincipal: McpAdapterOptions["getPrincipal"];
  /**
   * Where requests are kept: a SQLite file path, or any ChangeRequestStore.
   * Ignored when service is given.
   */
  store?: string | ChangeRequestStore;
  /** An existing service to use instead of building one from store. */
  service?: ChangeRequestService;
  /**
   * Where your retention terms are published (SEP section 1). The SEP requires them when
   * request content is kept beyond resolution, so with a store that keeps requests and no
   * policyUri, the install warns once through onWarning.
   */
  policyUri?: string;
  /**
   * Gets setup warnings, such as a missing policyUri. Defaults to Node's
   * process.emitWarning where there is one. Pass () => {} to silence them, for example
   * when your store drops request content at resolution.
   */
  onWarning?: (message: string) => unknown;
  /** A page listing shipped changes. Recommended when the changes feed is on (SEP section 12). */
  changelogUri?: string;
  /**
   * Hand status events to the server's Events extension. Setting this advertises
   * events: true, and the server must then list changeRequestUpdatedEventType in events/list.
   * Each service subscribes once per publishEvent function, for the service's life: pass
   * the same function every time you install one service (for example on a server built
   * per request), or each change is published once per function. No event is published
   * for anonymous requests or credentials marked by isSharedCredential.
   */
  publishEvent?: (event: StatusEvent) => void | Promise<void>;
  /** Register the change_requests_* tools for clients without the extension. Default true. */
  legacyTools?: boolean;
  /** Add the update notice to every tool registered after this call. Default true. */
  noticeOnAllTools?: boolean;
  /**
   * Answer server/discover (SEP section 1) when the server does not answer it already.
   * Default true. The MCP SDK this package builds on has no handler of its own for it yet.
   */
  discover?: boolean;
  /**
   * How long, in milliseconds, a client may treat the server/discover answer as fresh
   * (MCP caching, ttlMs). Default 300000, five minutes.
   */
  discoverTtlMs?: number;
  /** Extra text for the legacy submit tool's description. */
  submitGuidance?: string;
  timeZone?: string;
}

export interface InstalledChangeRequests {
  service: ChangeRequestService;
  settings: ServerExtensionSettings;
  /** Wraps a tool handler so its results carry the update notice. Already applied when noticeOnAllTools is on. */
  withUpdateNotice: <A extends unknown[], R extends { content?: unknown[]; _meta?: Record<string, unknown> }>(
    handler: (...args: A) => Promise<R> | R,
  ) => (...args: A) => Promise<R>;
  /** Whether the connected client advertised the extension, at initialize or on this request. */
  clientSupports: (call?: { _meta?: Record<string, unknown> }) => boolean;
}

const paramsSchema = z.record(z.string(), z.unknown()).optional();
const requestSchema = <M extends string>(method: M) => z.object({ method: z.literal(method), params: paramsSchema });

const warnedStores = new WeakSet<object>();

type Publisher = NonNullable<ChangeRequestsOptions["publishEvent"]>;
/** The publishers each service already has a status-event listener for. */
const publishers = new WeakMap<ChangeRequestService, WeakSet<Publisher>>();

/**
 * One listener per service and publisher, kept for the service's life, however many
 * servers install them or close: the fetch handler builds a server for every request, and
 * a status change made between requests must still be published. It subscribes through
 * the service it is given, so a wrapper's own rules (for example on statusOf) apply.
 * Internal: changeRequestsFetchHandler() calls it when it is created.
 */
export function subscribeOnce(service: ChangeRequestService, publish: Publisher): void {
  let known = publishers.get(service);
  if (known?.has(publish)) return;
  service.subscribe(async (event) => {
    if (event.type !== "status_changed" && event.type !== "withdrawn") return;
    // Anonymous requests have no principal to deliver to, and a shared credential's users
    // must not see each other's requests (SEP sections 3 and 7), as with the inbox.
    if (!service.hasInbox(event.principal)) return;
    await publish({
      type: CHANGE_REQUEST_UPDATED,
      principal: event.principal,
      requestId: event.requestId,
      payload: await service.statusOf(event.requestId),
      at: event.at,
    });
  });
  // Recorded only once the subscription worked, so a failed one is tried again.
  if (!known) publishers.set(service, (known = new WeakSet()));
  known.add(publish);
}

/** Gives a setup warning. A failing onWarning, sync or async, never breaks the install. */
function warn(onWarning: ((message: string) => unknown) | undefined, code: string, message: string): void {
  try {
    if (onWarning) {
      const result = onWarning(message);
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        void Promise.resolve(result).catch(() => {});
      }
      return;
    }
    const proc = (globalThis as { process?: { emitWarning?: (message: string, options: { code: string }) => void } }).process;
    proc?.emitWarning?.(message, { code });
  } catch {
    // A warning is advice: setup goes on.
  }
}

function toMcpError(error: unknown): unknown {
  if (isChangeRequestError(error)) return new McpError(error.code, error.message, error.data);
  return error;
}

function withoutMeta(params: Record<string, unknown> | undefined): Record<string, unknown> {
  const { _meta: _ignored, ...rest } = params ?? {};
  return rest;
}

function stringParam(params: Record<string, unknown>, name: string): string {
  const value = params[name];
  if (typeof value !== "string" || value === "") {
    throw new McpError(-32602, `${name} is required.`, { reason: "invalid_params" });
  }
  return value;
}

/** The revision this server advertises: the specVersion option, or the one this package implements. */
export function advertisedRevision(options: Pick<ChangeRequestsOptions, "specVersion">): string | undefined {
  const option = options.specVersion;
  if (option === undefined) return SPEC_VERSION;
  let value: string | undefined;
  try {
    value = typeof option === "function" ? option() : option;
  } catch {
    // Like the notice counts: a failing lookup leaves the field out, never fails the call.
    value = undefined;
  }
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Adds the Agent Change Requests extension to an McpServer. Call it before
 * server.connect(), and before registering the app's own tools so their results
 * carry the update notice.
 */
export function installChangeRequests(server: McpServer, options: ChangeRequestsOptions): InstalledChangeRequests {
  const low = server.server;
  // The server's own version is the feed's currentVersion unless the app says otherwise.
  const serverVersion = (low as unknown as { _serverInfo?: { version?: string } })._serverInfo?.version;
  const builtStore = options.service
    ? undefined
    : options.store === undefined || typeof options.store === "string"
      ? SqliteStore.open(options.store ?? ":memory:")
      : options.store;
  const service =
    options.service ??
    new ChangeRequestService({
      ...(serverVersion ? { currentVersion: serverVersion } : {}),
      ...options,
      store: builtStore!,
    });
  const store = service.storeIdentity;
  if (service.keepsContent && !options.policyUri?.trim() && !warnedStores.has(store)) {
    // Once per store: the fetch handler and per-request servers install on every request.
    warnedStores.add(store);
    warn(
      options.onWarning,
      "ACR_NO_RETENTION_TERMS",
      "Agent Change Requests: this store keeps request content, and no policyUri publishes your retention terms (SEP section 1, Security Implications). Set policyUri, or pass onWarning: () => {} if the store drops content at resolution.",
    );
  }

  const settings: ServerExtensionSettings = {
    kinds: [...service.kinds],
    acceptanceTests: service.acceptanceTests,
    events: Boolean(options.publishEvent),
    anonymous: service.anonymous,
    changes: service.changesEnabled,
  };
  const advertised = advertisedRevision(options);
  if (advertised) settings.specVersion = advertised;
  if (options.policyUri?.trim()) settings.policyUri = options.policyUri.trim();
  if (options.changelogUri) settings.changelogUri = options.changelogUri;

  const ids = advertisedIds(options);
  low.registerCapabilities({ extensions: underEach(options, settings) } as never);

  const clientSupports = (call?: { _meta?: Record<string, unknown> }): boolean => {
    const fromInit = (low.getClientCapabilities() as { extensions?: Record<string, unknown> } | undefined)?.extensions;
    if (ids.some((id) => fromInit?.[id] !== undefined)) return true;
    const perRequest = call?._meta?.[CLIENT_CAPABILITIES_META_KEY] as { extensions?: Record<string, unknown> } | undefined;
    return ids.some((id) => perRequest?.extensions?.[id] !== undefined);
  };

  const adapter: McpAdapterOptions = {
    service,
    appName: options.appName,
    extensionId: options.extensionId,
    getPrincipal: options.getPrincipal,
  };
  if (options.extensionAliases?.length) adapter.extensionAliases = options.extensionAliases;
  if (options.changesScope) adapter.changesScope = options.changesScope;
  if (options.submitGuidance) adapter.submitGuidance = options.submitGuidance;
  if (options.timeZone) adapter.timeZone = options.timeZone;
  // With no tools, there is nothing the notice lines could name: send only the _meta counts.
  if (options.legacyTools === false) adapter.metaOnly = true;

  // ---- Protocol methods ---------------------------------------------------

  const handle = <M extends string>(
    method: M,
    fn: (principal: string | null | undefined, params: Record<string, unknown>) => Promise<Record<string, unknown>>,
  ) => {
    low.setRequestHandler(requestSchema(method), async (request, extra) => {
      try {
        const principal = await options.getPrincipal(extra as CallInfo);
        const params = withoutMeta(request.params);
        const result = await fn(principal, params);
        // SEP section 1: every answer names the revision this server implements, so a
        // relaying server learns of a newer one from a call it already makes.
        // By now the method has done its work. A notice count that cannot be read is left
        // out, as on the tool path: it must not turn a stored submit into an error.
        let counts: ReturnType<typeof noticeMeta>;
        try {
          // Only a list or get read with markSeen: false is quiet; other methods do not take it.
          const quiet = params.markSeen === false && (method === METHODS.list || method === METHODS.get);
          counts = noticeMeta(await service.notices(principal, { quiet }));
        } catch {
          counts = undefined;
        }
        const revision = advertisedRevision(options);
        const meta = { ...counts, ...(revision ? { specVersion: revision } : {}) };
        return { ...result, _meta: underEach(options, meta) };
      } catch (error) {
        throw toMcpError(error);
      }
    });
  };

  handle(METHODS.submit, async (principal, params) => ({ ...(await service.submit(principal, params)) }));
  handle(METHODS.get, async (principal, params) => {
    const ticket = params.ticket;
    if (ticket !== undefined && typeof ticket !== "string") {
      throw new McpError(-32602, "ticket must be a string.", { reason: "invalid_params" });
    }
    return { ...(await service.get(principal, stringParam(params, "requestId"), ticket, { markSeen: params.markSeen })) };
  });
  handle(METHODS.list, async (principal, params) => {
    const { remind, ...query } = params;
    if (remind !== undefined && remind !== false) {
      throw new McpError(-32602, "remind accepts only false.", { reason: "invalid_params" });
    }
    const page = await service.list(principal, query);
    // SEP section 7: the principal dismisses the reminder to confirm. After the read, so a
    // request this call just picked up is covered too.
    if (remind === false) await service.dismissConfirmReminder(principal);
    return { requests: page.items, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };
  });
  handle(METHODS.withdraw, async (principal, params) => ({
    ...(await service.withdraw(principal, stringParam(params, "requestId"))),
  }));
  handle(METHODS.confirm, async (principal, params) => ({
    ...(await service.confirm(principal, { ...params, requestId: stringParam(params, "requestId") } as never)),
  }));

  // Counts only, so any caller may read it, anonymous ones included (SEP section 13).
  handle(METHODS.scorecard, async () => ({ ...(await service.serverScorecard()) }));

  if (service.changesEnabled) {
    handle(METHODS.changes, async (principal, params) => ({ ...(await service.changes(principal, params, options.changesScope ?? {})) }));
  }

  // ---- Tools for clients without the extension ----------------------------

  if (options.legacyTools !== false) {
    const tools = registerChangeRequestTools(server, adapter);
    // A client with the extension shows the model its own submit tool, so the model
    // should see one way to submit. One McpServer serves one connection, so this is per client.
    const submitTool = tools["change_requests_submit"];
    const previous = low.oninitialized;
    low.oninitialized = () => {
      if (submitTool && clientSupports()) submitTool.disable();
      previous?.();
    };
    // A stateless server is built for one HTTP request and never sees initialize, so the
    // client's support arrives on the tools/list request itself. Leave the submit tool
    // out of that one answer. McpServer keeps its handlers in a private map.
    const handlers = (low as unknown as { _requestHandlers?: Map<string, (request: unknown, extra: unknown) => Promise<unknown>> })._requestHandlers;
    const listTools = handlers?.get("tools/list");
    if (handlers && listTools) {
      handlers.set("tools/list", async (request, extra) => {
        const result = (await listTools(request, extra)) as { tools?: { name: string }[] };
        const params = (request as { params?: { _meta?: Record<string, unknown> } }).params;
        if (!Array.isArray(result.tools) || !clientSupports(params)) return result;
        return { ...result, tools: result.tools.filter((tool) => tool.name !== "change_requests_submit") };
      });
    }
  }

  // ---- Discovery -------------------------------------------------------------

  // MCP's server/discover answers with what initialize would: the protocol versions, the
  // capabilities (this extension's settings among them) and the server's name. Over stdio,
  // in memory, and in the stateless fetch handler it answers before initialize. The
  // versions are the SDK's own: a client asking for a newer one gets MCP's unsupported
  // version error, which lists them, and falls back to initialize. Over HTTP, the SDK's
  // transport refuses such a client's version header before the handler runs.
  if (options.discover !== false) {
    // A host that answers it already, with its own handler or with a fallback handler
    // that takes every method without one, keeps its answer.
    const handlers = (low as unknown as { _requestHandlers?: Map<string, unknown> })._requestHandlers;
    // Without the SDK's handler map in sight, it cannot tell whether the SDK answers it
    // itself, so it leaves the method alone.
    if (handlers && !handlers.has(DISCOVER_METHOD) && !low.fallbackRequestHandler) {
      const ttl = options.discoverTtlMs;
      const ttlMs = typeof ttl === "number" && Number.isFinite(ttl) && ttl >= 0 ? Math.floor(ttl) : DISCOVER_TTL_MS;
      low.setRequestHandler(requestSchema(DISCOVER_METHOD), async (request) => {
        // A client on a protocol version this server does not speak (MCP 2026-07-28 and
        // later name it in _meta) is told which ones it does, and falls back to initialize.
        const meta = request.params?._meta as Record<string, unknown> | undefined;
        const requested = meta?.[PROTOCOL_VERSION_META_KEY];
        const supported = [...SUPPORTED_PROTOCOL_VERSIONS];
        if (requested !== undefined && !(typeof requested === "string" && supported.includes(requested))) {
          throw new McpError(UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version.", { supported, requested });
        }
        return discoveryResult(low, ttlMs);
      });
    }
  }

  if (options.noticeOnAllTools !== false) {
    const register = server.registerTool.bind(server);
    server.registerTool = ((name: string, config: unknown, callback: (...args: unknown[]) => unknown) =>
      register(name, config as never, withUpdateNotice(adapter, callback as never) as never)) as typeof server.registerTool;
  }

  // ---- Status events --------------------------------------------------------

  // Subscribed last, once the rest of the install has worked, so a failed install leaves
  // no publisher behind.
  if (options.publishEvent) subscribeOnce(service, options.publishEvent);

  return {
    service,
    settings,
    withUpdateNotice: (handler) => withUpdateNotice(adapter, handler),
    clientSupports,
  };
}

/**
 * The server/discover answer, read when the call arrives so it holds every capability
 * registered by then, the host's own included. The SDK keeps these fields private.
 */
function discoveryResult(low: McpServer["server"], ttlMs: number): Record<string, unknown> {
  const inner = low as unknown as {
    _capabilities?: Record<string, unknown>;
    _serverInfo?: { name: string; version: string };
    _instructions?: string;
  };
  const result: Record<string, unknown> = {
    resultType: "complete",
    supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
    capabilities: structuredClone(inner._capabilities ?? {}),
    // MCP's caching hints, which a discovery answer must carry. Private, because a host
    // may register different capabilities for different callers.
    ttlMs,
    cacheScope: "private",
  };
  if (inner._serverInfo) result._meta = { [SERVER_INFO_META_KEY]: { ...inner._serverInfo } };
  if (inner._instructions) result.instructions = inner._instructions;
  return result;
}
