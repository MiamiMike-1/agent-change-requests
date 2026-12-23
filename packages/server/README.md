# @agent-change-requests/server

Server side of [Agent Change Requests](../../SEP-0000-agent-change-requests.md), a community MCP extension (identifier `org.agentchangerequests/change-requests`): agents tell your MCP server what is broken or missing, and your server answers back when the fix ships.

It handles the parts every server needs the same way:

- **Protocol methods:** `changeRequests/submit`, `/get`, `/list`, `/withdraw`, `/confirm`, and `/changes` as middleware for `McpServer`, advertised under `capabilities.extensions`, in one call.
- **SQLite store:** `SqliteStore` on `node:sqlite` (Node 22.5 and later; before 22.13 run Node with `--experimental-sqlite`) or `better-sqlite3`, so requests outlive the session that filed them.
- **Status events:** `changeRequest.updated` with the status object, handed to your Events implementation on every status change.

- **Request rules:** the fields and limits in SEP section 3, idempotency keys, and a daily cap per caller.
- **Lifecycle:** `received` through `shipped`, with terminal statuses that never move again.
- **Inbox:** requests belong to the authenticated caller, not the session. Any later session collects the answer.
- **Spec revision:** the settings object advertises `specVersion` (exported as `SPEC_VERSION`), the revision of the draft this package implements. [spec-revisions.json](https://github.com/MiamiMike-1/agent-change-requests/blob/main/spec-revisions.json) lists the revisions as changes feed entries.
- **Update notice:** a count in `_meta` and one plain line of text on every tool result while an update is unread.
- **Reminder to confirm:** once a shipped request has been read, `{ "unconfirmed": <count> }` and the line "N of your shipped change requests have not been checked yet. Call change_requests_list to see which, try each one, then confirm it.", at most once every `confirmReminderEveryHours` (default 24), until the requester confirms, dismisses it (`change_requests_list` with `remind: false`, or `service.dismissConfirmReminder()`), or `confirmReminderDays` (default 30, 0 turns it off) pass after the change went live. Meanwhile the request's status carries its description, target, and acceptance tests, so a later session can retry it.
- **What's new:** a version-keyed changes feed (SEP section 12) of everything the server ships, whoever asked for it, with a notice for unread breaking changes and deprecations that each caller can turn off.
- **Anonymous callers (opt in):** requests without a signed-in principal, each answered with a ticket that reads that one request and, once it ships, confirms it.
- **Requests one level up (opt in):** requests about an extension itself, relayed to the endpoint its maintainers name with no account or credential, and the answer synced back to the requester.
- **Confirmation:** the requester's own verdict on a shipped change, kept separately from the server's claim, plus whether it adopted the change.
- **Scorecard:** `changeRequests/scorecard` (SEP section 13) gives any caller the server's own figures in a fixed shape: requests, shipped, median time to live, and requester confirmations, with an anonymous request counted as ineligible until its ticket confirms it, and every confirmation broken out by who controls the requester (`requesterRelationship`: `operator_controlled`, `independently_controlled`, or `unknown`, the default and the label for every ticket confirmation). The `requesterRelationship` option may return a promise, so it can read roles from a database. A sole owner's own confirmations count, labeled operator-controlled. `byTarget` counts requests and shipped requests by what they are about (a tool, the server, an extension), and `relayed` and `relayedShipped` count those passed on to an extension's maintainers' endpoint (not those only mirrored to an issue tracker), in total and inside each `byTarget` entry, so a reader adding several servers' scorecards can subtract them and count a relayed request once. Each sink says whether its place keeps a scorecard (`scored`: `true` for an endpoint, `false` for a mirror); a link it cannot classify, because its sink does not say or is gone, leaves both counts out. The other counts are per server and are not meant to be summed. Each caller also gets its own requests' stages and times, and the running numbers (build time, human time, gaps), through the `change_requests_scorecard` tool.
- **Health check:** a route that needs no credential and says whether the server can reach its store, without returning any data.
- **MCP tools:** `change_requests_submit`, `_list`, `_get`, `_withdraw`, `_confirm`, `_scorecard`, and `whats_new` on any `McpServer` from `@modelcontextprotocol/sdk`.

## What your app supplies

| Piece | What to provide |
|---|---|
| Storage | A `ChangeRequestStore`. `SqliteStore` (from `@agent-change-requests/server/sqlite`) works out of the box; `MemoryStore` is included for tests. For Postgres, `PostgresStore` and `SupabaseStore` use the tables in [`migrations/postgres.sql`](migrations/postgres.sql) (see [Postgres store](#postgres-store) and [Supabase store](#supabase-store)). For any other database, implement the interface and run the conformance suite. `update()` must write only when the stored `revision` matches, so two writers never overwrite each other. `list()` pages by position (see `encodeListCursor`), and honors `order: "created"` for full scans. The daily caps hold under concurrent submits only on a store with `insertWithinCap()` (`MemoryStore`, `SqliteStore`); on others a burst can pass them by a few. Merges of duplicates are safe under concurrency only on a store with `linkDuplicate()` (all four built-in stores); add `duplicatesOf()` too, with an index on `duplicateOf`, or every inbox read pages through all requests to count demand. |
| Auth | `getPrincipal(call)`: the user or account the server already authenticates. Return `null` when there is none. Never a session id, and never an OAuth client id, which every user of that client shares. |
| Notify | `onEvent(event)`: called on every submit, status change, stage, confirmation, and withdrawal. Use it to tell whoever builds changes, or to publish MCP Events. |
| Build side | Call `transition()` when a request is triaged, planned, built, shipped, or declined, and `recordStage()` when it is approved, gets a pull request, merges, publishes, and goes live. Call `publishChange()` for every change a caller can observe, asked for or not. A CI or release script is the natural place. |
| Settings | `appName`, `extensionId` (the identifier to advertise; the extension's own is `org.agentchangerequests/change-requests`, and examples here use `com.example/change-requests`), `extensionAliases` (identifiers to keep advertising alongside, such as a vendor prefix used before; there is no deadline to drop one, and SEP section 1 asks you not to add a prefix you never advertised), accepted `kinds`, and `dailyCap`. |

## Quick start: the protocol middleware

```ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { installChangeRequests } from "@agent-change-requests/server/middleware";

const server = new McpServer({ name: "my-app", version: "1.4.0" });
const { service } = installChangeRequests(server, {
  appName: "My App",
  extensionId: "com.example/change-requests",
  store: "change-requests.db",                // a SQLite file, or any ChangeRequestStore
  policyUri: "https://example.com/change-requests-policy", // your retention terms
  getPrincipal: (call) => {
    const userId = call.authInfo?.extra?.userId; // the signed-in user, never authInfo.clientId
    return typeof userId === "string" ? userId : null;
  },
});

// Register your own tools after the install: their results carry the update notice.
server.registerTool("list_things", { description: "List things." }, async () => ({ content: [{ type: "text", text: "[]" }] }));
```

Call `installChangeRequests` before `server.connect()`. With a store that keeps requests (a SQLite file, Postgres, Supabase, or your own store unless it sets `persistent: false`; for an in-memory database passed to `new SqliteStore(db)`, set `store.persistent = false`) and no `policyUri`, it warns once, because SEP Security Implications require published retention terms when request content outlives resolution. Warnings go to `onWarning`, or to `process.emitWarning` (code `ACR_NO_RETENTION_TERMS`) by default; pass `onWarning: () => {}` if your store drops content at resolution. It:

- advertises the SEP section 1 settings object under `capabilities.extensions[extensionId]` in the `initialize` result and in its `server/discover` answer (SDK 1.x has no `server/discover` yet, so the middleware answers it, with the SDK's protocol versions and a `ttlMs` you can set with `discoverTtlMs`, unless the server already does when `installChangeRequests` runs, by its own or a fallback handler; a handler the host registers later replaces it, so include the extension's settings in that one; turn the middleware's off with `discover: false`),
- answers the `changeRequests/*` methods (`/changes` too, when the store keeps the feed), with errors as JSON-RPC `-32602` and `data.reason` from SEP section 10, and the update count in each result's `_meta`,
- registers the `change_requests_*` tools for clients that do not implement the extension, and hides `change_requests_submit` from clients that do, so the model sees one way to submit (`legacyTools: false` turns the tools off),
- wraps every tool registered after it with the update notice (`noticeOnAllTools: false` turns that off; `withUpdateNotice` is returned for tools registered earlier),
- with `publishEvent`, advertises `events: true` and hands a `changeRequest.updated` event with the status object to your Events implementation on every status change, except for anonymous requests and credentials marked by `isSharedCredential`. The service subscribes once per `publishEvent` function and keeps the listener for its life, so when you install one service on many servers (for example one per request), pass the same function each time; a new function per install adds a listener each time. List `changeRequestUpdatedEventType` in your `events/list` and deliver each event only to subscriptions its `principal` holds.

One `McpServer` serves one connection, so hiding the submit tool is per client.

When `legacyTools` is false the server exposes no tool the notice lines could name, so it sends only the `_meta` counts, as SEP sections 7 and 12 require.

## What's new: the changes feed

`SqliteStore` and `MemoryStore` also keep the changes feed, so the middleware advertises `changes: true`, answers `changeRequests/changes`, and registers a `whats_new` tool. Publish entries from your release script:

```ts
await service.publishChange({
  version: "1.5.0",
  type: "deprecated",            // added, changed, deprecated, removed, or fixed
  summary: "export_csv is deprecated. Use export_report with format csv.",
  changed: [{ type: "tool", name: "export_csv" }],
  removeAfter: "2027-02-01",
  changeRequestIds: ["crq_..."], // requests this resolved; each owner sees only its own ids
});
```

- `changeRequests/changes` takes `sinceVersion` or `since`, plus `cursor` and `limit`, and returns `currentVersion` (the `McpServer`'s version unless you pass `currentVersion`) and the entries after that point, newest first. Versions compare as semantic versions; pass `compareVersions` for another scheme.
- It needs no signed-in caller. Anonymous callers and shared credentials see the entries marked `availability: "all"`; a signed-in principal also sees `requester` entries released to it.
- `removed` entries are always breaking. Set `breaking: true` on any other change that can make a call that worked before fail.
- Each signed-in principal gets `{ "changes": <count> }` in `_meta` and the line "N changes may affect your use of this server. Call whats_new to see them." while breaking or deprecated entries are unread. An entry counts as read once the feed returns it, on one page or across every page of one run with the same parameters; a `sinceVersion` or `since` that leaves an entry out leaves it unread. The server keeps one place per principal, so an older breaking or deprecated entry left unread keeps the newer ones counted until it is read. A principal's first call sets the starting point, so new callers are not told about old deprecations. `whats_new` with `notify: false` turns the notice off for that principal (`service.setChangeNotice()` does the same).
- `changes: false` turns the feed off. A database store implements `ChangeFeedStore` next to `ChangeRequestStore`, or you pass a separate one as `feed`. [`migrations/postgres.sql`](migrations/postgres.sql) has the two tables.

Set `changelogUri` too, so people without an agent can read the same list.

## Anonymous callers

Off by default. Turn it on only with another abuse control in front of the server, as the SEP's security section advises:

```ts
installChangeRequests(server, { /* ... */ anonymous: true, anonymousDailyCap: 50 });
```

- When `getPrincipal` returns `null`, `changeRequests/submit` still accepts the request and returns a `ticket` (`crt_...`). The ticket is a bearer credential for that one request: pass `requestId` and `ticket` to `changeRequests/get` (and `change_requests_get`) to read it, and to `changeRequests/confirm` (and `change_requests_confirm`) to report whether the shipped change worked, at most 10 times. A wrong ticket reads as `not_found`.
- Anonymous callers have no inbox, no update notice, no withdraw, and no status events.
- `changeRequests/list` and `changeRequests/get` take `markSeen: false` (SEP revision 2026.12.13): the same answer, with every update left unread, for reads that are not the requester collecting its answers, such as a client's duplicate check. Open requests in `list` carry their `target`.
- They share one principal, `ANONYMOUS_PRINCIPAL`: one daily cap across all of them (`anonymousDailyCap`, default 50), and one unit of demand however many of them ask. A signed-in principal with that value is refused.
- The store keeps the ticket so a repeated idempotency key gets the same answer back, so treat the store as holding credentials.

The [demo server](../demo) uses exactly this, and [`@agent-change-requests/client`](../client) is the matching client.

## Quick start: tools only

```ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ChangeRequestService, MemoryStore } from "@agent-change-requests/server";
import {
  registerChangeRequestTools,
  withUpdateNotice,
  type McpAdapterOptions,
} from "@agent-change-requests/server/mcp";

const service = new ChangeRequestService({
  store: new MemoryStore(),
  onEvent: (event) => console.log("change request", event.type, event.requestId),
});

const server = new McpServer({ name: "my-app", version: "1.4.0" });
const options: McpAdapterOptions = {
  service,
  appName: "My App",
  extensionId: "com.example/change-requests",
  // The signed-in user your auth layer puts on the request. Not authInfo.clientId,
  // which every user of the same OAuth client shares.
  getPrincipal: (call) => {
    const userId = call.authInfo?.extra?.userId;
    return typeof userId === "string" ? userId : null;
  },
};

registerChangeRequestTools(server, options);

// Wrap your own tools so their results carry the update notice too.
server.registerTool(
  "list_things",
  { description: "List things." },
  withUpdateNotice(options, async () => ({ content: [{ type: "text", text: "[]" }] })),
);
```

On the build side:

```ts
await service.recordStage(requestId, "approved", new Date().toISOString());
await service.transition(requestId, { status: "building" });
await service.transition(requestId, {
  status: "shipped",
  version: "1.5.0",
  resolution: { availability: "all", workaroundObsolete: true },
});
```

The requester sees the update the next time it calls any wrapped tool, reads it with `change_requests_list`, re-runs its acceptance test, and reports with `change_requests_confirm`.

**Recording a stage late.** Stage times are when something happened, not when you wrote it down. If a change went live before you marked it shipped, pass the real time as `at`: `transition(requestId, { status: "shipped", at: "2026-11-19T04:01:11Z", ... })`. `recordStage()` takes the time the same way, so approved, built, merged and published can be filled in afterwards. Pass `{ approximate: true }` when the time is a reconstruction. The scorecard uses these times. `updatedAt` stays the time of your write, so a caller polling with `updatedSince` still sees the late update.

## Reporting back to the spec

Every request carries `about`: `app` for the server's own tools, or `spec` for the change request tools and the standard itself. A request that targets one of the `change_requests_*` tools is marked `spec` on its own, and an agent can set it for anything else about the standard. A request the agent marks `app` stays on this server even when its target names the change requests extension, under any identifier: it is about this server's implementation, not the standard. A request that targets `whats_new` stays `app`: that tool lists this server's own changes, so a problem with what it says is the server's to fix, not the extension's maintainers'.

Because every server that uses this package computes the same scorecard and the same tag, their numbers line up. A periodic job can read each server's `changeRequests/scorecard` (or the `change_requests_scorecard` tool) and `change_requests_list` with `about: "spec"`, and draft one cross-server report for the spec's maintainers: the numbers per server and the lessons about the standard, written without any server's data.

### Relaying requests to an extension's maintainers

An agent can also file a request about the extension itself with `target: { type: "extension", name: "<extension id>", component: "spec" | "server-sdk" | "client-sdk" }`. Those are marked `spec` too. The same target works for any extension the server implements. To send them one level up, attach an `UpstreamRelay`:

```ts
import { ChangeRequestsEndpointSink, UpstreamRelay } from "@agent-change-requests/server";
import { endpointCaller } from "@agent-change-requests/server/endpoint";

const extensionId = "com.example/change-requests";
const relay = new UpstreamRelay({
  service,
  // One sink per extension, keyed by its identifier: the endpoint that extension's
  // maintainers name in its specification.
  sinks: {
    [extensionId]: new ChangeRequestsEndpointSink({
      call: endpointCaller("https://maintainers.example.com/mcp", { extensionId }),
    }),
  },
  // Also relay spec requests that target a change_requests_* tool.
  extensionId,
  // Optional: uncomment to name this server to the maintainers (sent as relayedBy).
  // serverName: "Example MCP",
});
relay.attach(); // forwards each new spec request after submit answers
// A request about this extension goes out under extensionId whatever identifier it names,
// so one sink key is enough, and it must be extensionId's: a sink under any other key for
// this extension only follows requests already forwarded under it, and sends nothing new.
// Changing extensionId later, or upgrading from before 0.21.0?
// Requests already forwarded are recorded under the key they went out under: keep that key
// too, pointed at the same endpoint, while they are open. sync() and confirmUpstream() look
// a request up by that key.

// On a schedule: retry what could not be sent, then read the answers.
// Shipped upstream -> shipped here, declined upstream -> declined here.
await relay.forwardPending();
await relay.sync();
```

Several relays can share one store, for example two processes or serverless instances of the same server. Each one claims a request in the store before it sends it, so only one sends, and the others stand back until the link is recorded or the claim runs out (`claimMinutes`, default 10). When a forward's outcome was never learned (the place took the request and the answer or the write of the link was lost), the next try asks the sink's optional `find(request)` whether the place already has it. `GitHubIssueSink` has one: it finds the issue by a hidden marker in its body, among the issues its own account opened (set `login` when the token is an app installation token). A maintainers' endpoint needs none, because it files by idempotency key. The daily cap is still counted per process.

`forwardPending()` stops only at the daily cap. A sink that is down is left alone for the rest of the run while other sinks go on. A request a sink refuses for good (it throws `UpstreamRejectedError`, as `ChangeRequestsEndpointSink` does when the endpoint answers `invalid_params`) goes to `onError` and is left for a day, so it never holds back the requests after it. The refusal is kept on the stored request, so this also holds where each scheduled run is a new process. After three refusals in a row the sink is left for the rest of the run, and the next run goes on with the requests it has not refused. After the day, one refused request per sink is tried first, and the others after the ones the sink has not refused.

No account, token, or sign-up is involved. The relay submits to the maintainers' endpoint as an anonymous caller, keeps the ticket it gets back on the stored record (never in anything a caller reads), and `sync()` reads the answer with that ticket.

**New revisions of the extension.** `sync()` also asks the maintainers' endpoint whether the extension has revisions newer than the one this server implements (SEP section 1). It uses the endpoint you already configured as the sink and sends only the revision string.

```ts
const relay = new UpstreamRelay({
  // ...
  onRevisions: (notice) =>
    tellOperator(`${notice.extension} is at ${notice.latest}; this server implements ${notice.implemented}. ` +
      `${notice.revisions.length} changes, ${notice.breaking} breaking.`),
});
const report = await relay.sync(); // report.revisions holds the same notices
```

The sink registered under `extensionId` is checked from this package's `SPEC_VERSION`. Set `implemented: { [extensionId]: "2026.12.03" }` if your server implements the extension itself at another revision, or `false` to turn the check off. `onRevisions` is called when a newer revision is first seen, and then about weekly until you catch up. If it throws, for example because your channel is down, the check stays due and the next sync tells you again. The relay reads the feed at most once per `revisionCheckEveryHours` (default 168) unless an answer names a newer revision. It keeps the time of its last check per extension identifier, so changing `extensionId` costs one extra feed read. It keeps it in memory: on a host that starts fresh for each run, pass `revisionState` with `get` and `set` backed by your database, or the feed is read on every run. If you wrap the sink to add your own guard, use `wrapSink(sink, { forward })` so the revision check survives. The summaries are the maintainers' text: show them as data, and do not let them drive an upgrade. `relay.checkRevisions()` runs the check alone. The endpoint names its revision on every answer, so when `sync()` has just read one and the endpoint is not ahead, the relay skips the feed call.

If you run a maintainers' endpoint, pass `advertisePublishedRevision: true` and `instructions: ({ specVersion }) => specVersion && specRevisionLine({ revision: specVersion })` to `changeRequestsFetchHandler`. The endpoint then advertises, as `specVersion`, as the feed's `currentVersion` and in that one instructions line, only the newest revision its changes feed holds, up to the one this package implements (SEP section 1). After an upgrade it keeps showing the earlier revision until the new entries are published, so no caller is told of a revision it cannot read yet. The feed is read at most once every 5 seconds (`{ cacheMs }`). A revision counts as on the feed once one of its entries is, which meets the rule only if you publish a revision's entries in one step and publish revisions in order, oldest first; otherwise you must pass `{ read }` returning the newest revision through which the feed is complete (its entries and those of every earlier revision are all there). The changes feed then shows no entry past the advertised revision, each request reading it under the revision it advertised, so a server checking it never reads part of a revision; a cursor from a run under a higher revision than the current one is refused and the caller starts again. `currentVersion` and `feedCeiling` must be left out. Pass the handler's returned `specVersion` to `anonymousScorecard` too. On a long-lived `McpServer` of your own, pass `specVersion` as a string to `installChangeRequests`.

**Telling the maintainers a fix worked.** After a relayed request ships and you have checked the fix yourself, for example by upgrading and re-running your tests, report it:

```ts
await relay.confirmUpstream(requestId, { outcome: "pass", evidence: "replay", testedVersion: "1.2.3" });
```

It confirms with the ticket and sends no identity. It is your server's own result: do not pass along what a requester reported.

The relay sends only `kind`, `title`, `description`, `target`, `failureMode`, and `impact`. It never sends the principal, `context`, or acceptance tests. It forwards at most 20 requests a day by default (`maxPerDay`). On forwarding, a `received` request moves to `triaged`, so the requester knows it was passed on. Say in your policy that you relay (SEP section 3). An extension with no entry in `sinks` is not relayed: its requests stay on this server like any other.

### Running a maintainers' endpoint

If you maintain an extension, the place you accept requests is this same package with anonymous callers on. `changeRequestsFetchHandler` gives you the whole endpoint as one `(Request) => Promise<Response>` function, which runs on Deno, Supabase Edge Functions, Cloudflare Workers, Bun, or Node, with no process to keep alive:

```ts
import { changeRequestsFetchHandler, rateLimiter } from "@agent-change-requests/server/fetch";
import { PostgresStore } from "@agent-change-requests/server/postgres";

const { handler, service } = changeRequestsFetchHandler({
  appName: "Example extension maintainers",
  extensionId: "com.example/change-requests",
  getPrincipal: () => null, // every relaying server is an anonymous caller
  anonymous: true,
  anonymousDailyCap: 200,
  legacyTools: false,
  store: new PostgresStore((text, params) => pool.query(text, params).then((r) => r.rows)),
  allow: rateLimiter({ limit: 30 }), // per address, per minute
  maxBodyBytes: 65_536,
});

Deno.serve(handler); // or export default { fetch: handler }
```

Name the URL in your extension's specification. Triage with `service.listAll()` and `service.transition()`; relaying servers pick up each answer by ticket.

An anonymous endpoint will receive junk. Plan for it:

- **Volume.** `anonymousDailyCap` bounds what is stored in a day (on `PostgresStore` and `SupabaseStore` a burst of concurrent submits can pass it by a few, since the count comes before the insert), and anonymous callers count as one principal toward `demand`. One caller could use the whole cap, so put a per-address limit in front of it with `allow`. `rateLimiter` keeps its counts in memory, which limits little on hosts that start a fresh instance per request; use your platform's limiter there.
- **Untrusted text.** Every field was written by a model you know nothing about. Never give request text to an agent that can act on it. Summarize and label with a model if you like, and keep a person on anything that changes code.
- **Publishing.** To work from an issue tracker, mirror requests into it on your side with an `UpstreamRelay` on the endpoint's own service and a `GitHubIssueSink` (`repo`, `apiBase` for your GitHub host, and a token only you hold) under your extension's identifier. Do not call `attach()` there, which would publish every submission as it arrives. Call `relay.forward(requestId)` for the requests you approve, so nothing reaches a public tracker unread. Closing the issue then answers the request.

## Postgres store

`PostgresStore` in `@agent-change-requests/server/postgres` keeps requests and the changes feed in the tables from [`migrations/postgres.sql`](migrations/postgres.sql), Supabase included. It takes a function that runs one parameterized query and returns the rows, so it works with any driver:

```ts
new PostgresStore((text, params) => pool.query(text, params).then((r) => r.rows)); // node-postgres
new PostgresStore((text, params) => sql.unsafe(text, params)); // postgres.js
```

It passes the store conformance suites below.

**Upgrading to 0.26.0:** run [`migrations/postgres.sql`](migrations/postgres.sql) again before you deploy. Every step in it can be repeated. It adds the `duplicate_of` column and its index, fills the column in from existing records (turning any record a driver stored as a quoted JSON string back into an object), and adds the `acr_link_duplicate` function, which merges a duplicate with both rows locked. Until it has run, writes fail with an error that says so, and the health check reports it.

## Supabase store

This is an optional adapter for one kind of host. Nothing else in the package uses it, it adds no dependency, and it is loaded only if you import it. The store interface, the other stores and the extension itself are the same with or without it.

Some hosts give server code a Supabase client but no database connection string. `SupabaseStore` in `@agent-change-requests/server/supabase` keeps the same tables through that client:

```ts
import { createClient } from "@supabase/supabase-js";
import { SupabaseStore } from "@agent-change-requests/server/supabase";

const store = new SupabaseStore(createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY));
```

Use a client made with the service role key, in server code only. The tables have row level security on and no policies, so a client made with the anon or publishable key reads nothing and cannot write. This package does not depend on `@supabase/supabase-js`: the store uses whatever client you pass.

Merging a duplicate calls the `acr_link_duplicate` database function through `rpc()`, which a client from `createClient()` has. On Supabase the migration lets only the service role call it.

Each store call is one or two API requests, so where you do have a connection string, `PostgresStore` is the faster choice. Both use the same tables, and you can switch between them.

`SupabaseStore` passes the same conformance suites, run against a real Postgres through a stand-in for the client.

## Store conformance

```ts
import { describe, it } from "vitest";
import { runStoreConformance } from "@agent-change-requests/server/testing";

runStoreConformance({ describe, it }, () => new MyPostgresStore(freshDatabase()));
// If it also keeps the changes feed:
runFeedStoreConformance({ describe, it }, () => new MyPostgresStore(freshDatabase()));
```

## Health check

A deployed server should be able to say whether it is up and can reach its store without anyone signing in first. Leave one route open and send it to `healthResponse`, before your credential check:

```ts
import { healthResponse, isHealthRequest } from "@agent-change-requests/server";

async function handle(request: Request): Promise<Response> {
  if (isHealthRequest(request)) {
    return healthResponse({
      store,
      method: request.method,
      extensionId: "com.example/change-requests",
      version: "1.4.0", // leave out to keep your version private
      onError: (error) => console.error("change request store unreachable", error),
    });
  }
  // ...check credentials, then handle MCP as usual
}
```

`GET <your MCP URL>/health` then answers `200 {"ok":true,"store":"reachable",...}`, or `503` with `"store":"unreachable"` when the store fails or takes longer than `timeoutMs` (3 seconds by default). `isHealthRequest` matches only GET and HEAD on a path ending in `/health`, so every other route keeps its credential check.

The route is public, so the answer is a fixed shape: no records, no counts, and never the error text, which goes to `onError` only. The probe is one read of a request id that does not exist. If your store can check itself more cheaply or more thoroughly, give it an optional `ping()` and the health check uses that. For a server that is not built on `Request` and `Response`, call `checkHealth(options)` and send the report yourself.

## Answering the scorecard before sign-in

SEP section 13 says `changeRequests/scorecard` needs no principal and a server should answer anonymous callers. If your MCP endpoint signs in every caller, put `anonymousScorecard` in front of your credential check, like the health route:

```ts
import { anonymousScorecard } from "@agent-change-requests/server/fetch";

const scorecard = anonymousScorecard({ service, appName: "Example MCP", extensionId: "com.example/change-requests" });

async function handle(request: Request): Promise<Response> {
  const answered = await scorecard(request);
  if (answered) return answered;
  // ...your credential check, then your MCP route as before.
}
```

Pass the same `service` your MCP route uses (`installChangeRequests(...).service`), and the same `extensionAliases` if you set any. It answers only a POST whose body is one JSON-RPC request for `changeRequests/scorecard` and that has no `Authorization` header, and returns `null` for everything else, with the body still unread. A signed-in request goes to your own route, which adds that caller's notice counts; set `includeSignedIn: true` to answer those here too. The answer goes through the same middleware and SDK transport as your route, so headers, params and `_meta` are handled the same way. One answer is computed per `cacheMs` (default 60000; `asOf` says when) and shared by every caller, so anonymous traffic does not read the store on each call. Bodies over `maxBodyBytes` (default 65536) are passed on. A store error reaches `onError`, never the caller, who gets a fixed message. Only `Authorization` counts as signed in: if your callers sign in with a cookie or another header, they get the anonymous answer here, without their notice counts. The answer does not pass through your own route, so add any response headers it needs there, such as CORS. If your route turns on DNS rebinding protection, pass the same `allowedHosts`, `allowedOrigins` and `enableDnsRebindingProtection` here, since this answers before your route's checks run. The cache is per helper, so build one per logical server: if one service serves several tenants, build one per tenant. The answer is always stateless JSON; a route that streams SSE or keeps sessions gets the same figures in a different frame. The body is read before your credential check, so your platform's request timeout and a per-address rate limit should sit in front of it, as for any open route.

## Install and stay current

```sh
npm install @agent-change-requests/server
```

Each release has a version number and an entry in the repository's [CHANGELOG](../../CHANGELOG.md). Patch and minor versions don't break existing calls; a major version can. To get an update pull request whenever a new version is published, add this to `.github/dependabot.yml` in your app's repository:

```yaml
version: 2
updates:
  - package-ecosystem: npm
    directory: "/"
    schedule:
      interval: weekly
    allow:
      - dependency-name: "@agent-change-requests/server"
```

The `allow` list keeps Dependabot to this package only. Drop it if you want updates for every dependency.

## Releasing (maintainers)

1. Update `version` in `packages/server/package.json` and add a CHANGELOG entry.
2. Merge to `main`, then push a tag named `server-v` plus the version, for example `server-v0.2.0`.
3. The release workflow runs the tests, builds, and publishes to npm with provenance.

The workflow publishes through npm trusted publishing, so no npm token is stored. Set it up on npmjs.com under the package's **Settings**, **Trusted publishing**, **GitHub Actions**, with this repository and the workflow file `release-server.yml`. The workflow passes no npm token: if one is set, npm publishes with it instead of trusted publishing, and npm refuses it once the package requires two-factor authentication.

## Not in this version

- MCP Events delivery itself. The SDK has no Events implementation yet, so `publishEvent` hands each `changeRequest.updated` event to yours.
- Evaluating acceptance tests. They are stored as data and never run.

## License

MIT. The specification in the root of this repository is CC0.
