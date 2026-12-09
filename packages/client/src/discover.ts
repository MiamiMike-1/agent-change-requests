// Reading a server's settings for the extension (SEP section 1). A server advertises them
// under capabilities.extensions, in its initialize result and in its server/discover
// result. The MCP SDK client keeps the first; the second is read here.

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpError, ResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { ServerSettings } from "./types.js";

/** The MCP method a client calls to learn a server's versions and capabilities. */
export const DISCOVER_METHOD = "server/discover";

// What server/discover said, per client and extension, and until when it is fresh (MCP
// caching: ttlMs from the answer, 0 when it gives none). null: the server answered and does
// not advertise the extension, or it has no server/discover. Each answer is tied to the
// connection it came from (the capabilities object initialize gave it), so a client that
// connects again, perhaps to another server, asks again.
interface Answer {
  settings: ServerSettings | null;
  freshUntil: number;
}
interface Kept {
  connection: object | undefined;
  byExtension: Map<string, Answer>;
}
const discovered = new WeakMap<Client, Kept>();

// How long a "no server/discover here" answer is kept: it does not change within a connection.
const NOT_OFFERED_FOR_MS = Number.POSITIVE_INFINITY;

function keptFor(client: Client): Map<string, Answer> {
  const connection = client.getServerCapabilities();
  const kept = discovered.get(client);
  if (kept && kept.connection === connection) return kept.byExtension;
  const fresh: Kept = { connection, byExtension: new Map() };
  discovered.set(client, fresh);
  return fresh.byExtension;
}

/**
 * True for an error that means the server does not offer server/discover to this client:
 * any JSON-RPC error the server sent back, whatever its code (older servers answer method
 * not found, invalid params, or a code of their own), or an HTTP 404 or 405 for the call.
 * A timeout is not one of them. A JSON-RPC error is known by the SDK's error name as well
 * as its class, so it holds for errors built by another copy of the SDK.
 */
const REQUEST_TIMEOUT = -32001;
function notOffered(error: unknown): boolean {
  const e = error as { name?: unknown; code?: unknown } | null;
  if (error instanceof McpError || e?.name === "McpError") {
    return typeof e?.code === "number" && Number.isInteger(e.code) && e.code !== REQUEST_TIMEOUT;
  }
  return e?.code === 404 || e?.code === 405;
}

/** How long discoverSettings waits for an answer, by default. */
export const DISCOVER_TIMEOUT_MS = 10_000;

/** SEP section 1: kinds is a nonempty list of strings. */
function usable(value: unknown): ServerSettings | null {
  const settings = value as ServerSettings | undefined;
  if (!settings || typeof settings !== "object" || !Array.isArray(settings.kinds)) return null;
  return settings.kinds.length > 0 && settings.kinds.every((k) => typeof k === "string") ? settings : null;
}

/**
 * The settings the server advertised at initialize or, failing that, in the last
 * server/discover answer on this connection, fresh or not. Null when neither names the
 * extension. To ask again once that answer is stale, call discoverSettings.
 */
export function knownSettings(client: Client, extensionId: string): ServerSettings | null {
  const extensions = (client.getServerCapabilities() as { extensions?: Record<string, unknown> } | undefined)?.extensions;
  return usable(extensions?.[extensionId]) ?? keptFor(client).get(extensionId)?.settings ?? null;
}

/**
 * The server's settings for the extension, asking server/discover when initialize did not
 * name them. An answer is reused while it is fresh by its ttlMs, then asked for again. A
 * server without server/discover counts as not advertising the extension there, for the
 * rest of the connection. Any other failure is passed on and not kept, so a later call asks
 * again.
 */
export async function discoverSettings(
  client: Client,
  extensionId: string,
  options: { timeoutMs?: number; now?: () => number } = {},
): Promise<ServerSettings | null> {
  const now = options.now ?? Date.now;
  const extensions = (client.getServerCapabilities() as { extensions?: Record<string, unknown> } | undefined)?.extensions;
  const fromInit = usable(extensions?.[extensionId]);
  if (fromInit) return fromInit;
  const kept = keptFor(client).get(extensionId);
  if (kept && now() < kept.freshUntil) return kept.settings;
  const asked = client.getServerCapabilities();
  let answer: Answer;
  try {
    const result = (await client.request({ method: DISCOVER_METHOD, params: {} } as never, ResultSchema, {
      timeout: options.timeoutMs ?? DISCOVER_TIMEOUT_MS,
    })) as {
      resultType?: unknown;
      capabilities?: { extensions?: Record<string, unknown> };
      ttlMs?: unknown;
    };
    // Only a complete answer says what the server offers.
    const complete = result.resultType === undefined || result.resultType === "complete";
    const ttl = typeof result.ttlMs === "number" && Number.isFinite(result.ttlMs) && result.ttlMs > 0 ? result.ttlMs : 0;
    answer = { settings: complete ? usable(result.capabilities?.extensions?.[extensionId]) : null, freshUntil: now() + ttl };
  } catch (error) {
    if (!notOffered(error)) throw error;
    answer = { settings: null, freshUntil: NOT_OFFERED_FOR_MS };
  }
  // Read the map again after the wait: another discovery may have stored its answer in it
  // meanwhile. If the client connected again, the answer belongs to the old connection.
  if (client.getServerCapabilities() === asked) keptFor(client).set(extensionId, answer);
  return answer.settings;
}
