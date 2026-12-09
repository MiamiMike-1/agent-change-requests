// Reading a server's settings for the extension (SEP section 1). A server advertises them
// under capabilities.extensions, in its initialize result and in its server/discover
// result. The MCP SDK client keeps the first; the second is read here, once per client.

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ErrorCode, McpError, ResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { ServerSettings } from "./types.js";

/** The MCP method a client calls to learn a server's versions and capabilities. */
export const DISCOVER_METHOD = "server/discover";

// What server/discover said, per client and extension. null: the server answered and does
// not advertise the extension, or it has no server/discover.
const discovered = new WeakMap<Client, Map<string, ServerSettings | null>>();

function usable(value: unknown): ServerSettings | null {
  const settings = value as ServerSettings | undefined;
  return settings && typeof settings === "object" && Array.isArray(settings.kinds) ? settings : null;
}

/**
 * The settings the server advertised at initialize or, failing that, in an earlier
 * server/discover answer. Null when neither names the extension.
 */
export function knownSettings(client: Client, extensionId: string): ServerSettings | null {
  const extensions = (client.getServerCapabilities() as { extensions?: Record<string, unknown> } | undefined)?.extensions;
  return usable(extensions?.[extensionId]) ?? discovered.get(client)?.get(extensionId) ?? null;
}

/**
 * The server's settings for the extension, asking server/discover when initialize did not
 * name them. The answer is kept for this client, so later reads cost nothing. A server
 * without server/discover counts as not advertising the extension there. Any other failure
 * is passed on and not kept, so a later call asks again.
 */
export async function discoverSettings(client: Client, extensionId: string): Promise<ServerSettings | null> {
  const known = knownSettings(client, extensionId);
  if (known) return known;
  const kept = discovered.get(client);
  if (kept?.has(extensionId)) return kept.get(extensionId) ?? null;
  let settings: ServerSettings | null;
  try {
    const result = (await client.request({ method: DISCOVER_METHOD, params: {} } as never, ResultSchema)) as {
      capabilities?: { extensions?: Record<string, unknown> };
    };
    settings = usable(result.capabilities?.extensions?.[extensionId]);
  } catch (error) {
    if (!(error instanceof McpError && error.code === ErrorCode.MethodNotFound)) throw error;
    settings = null;
  }
  const map = kept ?? new Map<string, ServerSettings | null>();
  map.set(extensionId, settings);
  discovered.set(client, map);
  return settings;
}
