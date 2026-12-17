# @agent-change-requests/client

Client side of [Agent Change Requests](../../SEP-0000-agent-change-requests.md), a community MCP extension (identifier `org.agentchangerequests/change-requests`), for `Client` from `@modelcontextprotocol/sdk`. It covers what SEP section 9 makes the client's job:

- **Advertising, with consent.** The extension is advertised only when the user or operator turned it on for this server, and never from an ephemeral or incognito session.
- **One submission tool for the model.** Its input matches `changeRequests/submit`, and the client writes its description, not the server.
- **Redaction.** Every model-written field and every argument value goes through a redaction pass before it is sent, and a review hook lets the user see the cleaned request.
- **Client-side controls.** A daily cap per server, no exact retry of an open request, a prompt to the model when an open request already covers the same target, and acceptance tests only when the server takes them.
- **The inbox.** When any response carries an update count, the client reads its inbox, records what shipped, and tells you which workarounds are obsolete. Without consent, it removes the notice line instead.
- **Confirmation.** The client re-runs the acceptance tests it sent, under its own authorization, and confirms the result.

## Quick start

```ts
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ChangeRequestsClient, FileLedger, changeRequestsCapabilities } from "@agent-change-requests/client";

const extensionId = "com.example/change-requests";
const consent = { consent: settings.changeRequestsEnabledFor("invoices"), ephemeral: session.incognito };

const client = new Client({ name: "my-agent", version: "1.0.0" }, {
  capabilities: changeRequestsCapabilities(extensionId, consent),
});
await client.connect(transport);

const changeRequests = new ChangeRequestsClient(client, {
  extensionId,
  ...consent,
  serverName: "Invoices",
  ledger: new FileLedger(".agent/change-requests/invoices.json"),
  redaction: { sensitiveValues: [user.name, workspace.name], foreignNames: otherServersToolNames },
  review: (draft, findings) => askUser(draft, findings), // optional
  // A duplicate's fix is its original's: status.original holds its version.
  onShipped: (status, entry) =>
    notes.add(`${entry.title} shipped in ${status.version ?? status.original?.version}; drop: ${entry.workaround ?? "your workaround"}`),
});
```

Show the model the submission tool next to the server's own tools, and route calls to it:

```ts
const tools = [...(await client.listTools()).tools];
if (changeRequests.enabled()) tools.push(changeRequests.submissionTool());

// when the model calls it
const result = await changeRequests.callSubmissionTool(args);
```

Pass every result from the server through `inspect`:

```ts
const raw = await client.callTool({ name, arguments: args });
const { result, inbox } = await changeRequests.inspect(raw);
// inbox?.shipped lists requests that shipped with workaroundObsolete: true
```

### Hosts that show the model structured content

Some hosts show the model a tool's `structuredContent` in place of its text, which drops the server's update notice line. SEP section 7 makes carrying the notice the client's job in that case. Show the model `modelContent` instead of building the text yourself:

```ts
const { modelContent } = await changeRequests.inspect(raw);
// [{ type: "text", text: "<structuredContent as JSON>" },
//  { type: "text", text: "Note from Invoices: 1 of your change requests has an update. Call change_requests_list to see them." }]
```

`modelContent(result)` and `noticeLine(result)` do the same without reading the inbox. The line is the server's own when the text carries one. Otherwise the client builds the same fixed line from the `_meta` count, naming `inboxToolName` if you set it, or the server's `change_requests_list` if the server lists it, and no line at all when the model has no inbox tool to call. The line never carries request titles or other request content. Without consent, or in an ephemeral session, there is no line (SEP section 9).

The changes line from SEP section 12 ("N changes may affect your use of this server. Call whats_new to see them.") is carried the same way, after the update line: the server's own line, or one built from `_meta.changes` naming `whatsNewToolName` or the server's `whats_new`. `changesNoticeLine(result)` returns it alone, and `inspect()` returns it as `changesNotice` with the count as `changes`.

The reminder to confirm from SEP section 7 ("N of your shipped change requests have not been checked yet. ...") goes between the two, by the same rules, built from `_meta.unconfirmed` when the server's line is missing. `confirmNoticeLine(result)` returns it alone, and `inspect()` returns it as `confirmNotice` with the count as `unconfirmed`. `confirmShipped()` answers it: it re-runs the tests of every shipped, unconfirmed request, from the ledger or from the server when this session has none, and confirms under the replay policy. Run it from a verification job the user approved (weekly is a reasonable start), with a `replayPolicy` that allows writes only in a scratch area. It finds pending work in the inbox, so it works from a fresh session whoever saw the reminder, and records `initiatedBy: "schedule"`.

`verificationDigest()` returns `{ pending, oldestDays, workaroundsToRetire, requestIds, text }`, or null when nothing is pending, for a person or an orchestrating agent. It holds counts and ids, not request content. Where it goes (a chat channel, an email, another agent) is up to the host and the project owner; the package sends nothing itself. In a job that also verifies, collect the digest after `confirmShipped()`, so it lists only what is left. Several projects can share one principal and so one inbox: pass `belongsToProject` to `pendingVerification()`, `confirmShipped()` or `verificationDigest()` to keep your own project's requests, or label the digest account-wide. Never build it from the server-wide scorecard.

After a request ships:

```ts
const { outcome, tests } = await changeRequests.retestAndConfirm(requestId);
// "pass" or "fail": confirmed with evidence "replay" and the server's version.
// "not_evaluated": a test could not run, so nothing was confirmed.
```

A replayed test is a real call under the user's authorization, so the client checks consent again before each one and asks the host's policy (SEP section 11). By default it replays `resources/read` and `prompts/get`, and a `tools/call` only when you set `trustReadOnlyHints: true` and the server marks the tool `readOnlyHint`. Annotations are hints, so set that only for servers you trust, or pass your own `replayPolicy(test, { readOnlyHint })`. A call the policy refuses is `not_evaluated`. When the client can't replay, confirm from what the agent saw in real use instead:

```ts
await changeRequests.confirm({ requestId, outcome: "pass", evidence: "observed", testedVersion: "1.7.0" });
```

**Duplicates.** `submit()` drops an exact retry of an open request (same kind, title, description, and target) as `already_filed`. A different request about a target with an open request comes back as `possible_duplicate` with the matches, because two problems can share a tool. Call `submit(params, { newProblem: true })` to file it anyway. The model-facing tool does the same: it lists the open requests and takes `newProblem: true` on a second call. Against a server at SEP revision 2026.12.13 or later, the check also reads the caller's open requests on the server, so a request filed by another session of the same principal counts too, and it reads with `markSeen: false`, so checking clears no update notice. A caller that sends its own `idempotencyKey` skips the server check, and a key used before reaches the server, which replays the request it filed (the client returns where that request stands now), unless this client's ledger already holds an open request on that target: an exact retry then comes back as `already_filed`, and a different request, or one the ledger adopted from the inbox, as `possible_duplicate` (`newProblem: true` gets past `possible_duplicate`, not `already_filed`). A caller with no inbox (refused as `unauthenticated` before any inbox read worked, or as `shared_credential`) is not asked again. A signed-in caller refused as `unauthenticated` after a read worked is asked again an hour later, since its sign-in may be refreshed.

## What's new: the changes feed

When the server advertises `changes: true`, `ChangesFeed` reads `changeRequests/changes` and surfaces the breaking and deprecated entries it has not recorded before. It never reads from the last version it saw, because a deprecation can be published under an older version. The first check reads every page. A server at SEP revision 2026.12.17 or later returns a `position` with the last page, the ledger keeps it, and each later check asks only for what was published after it (`after`); a server that refuses the position is read in full again. A check stops when the server repeats a cursor, or after 100 pages, and returns what it read with `incomplete: true`:

```ts
import { ChangesFeed, FileChangesLedger } from "@agent-change-requests/client";

const feed = new ChangesFeed(client, {
  extensionId: "com.example/change-requests",
  consent: true,                              // the user's choice; inspect() acts only with it
  ledger: new FileChangesLedger(".agent/invoices-changes.json"),
  targets: ["list_invoices"],                 // only surface entries about tools you use
  onChange: (entry) => tellTheUser(entry),    // breaking and deprecated entries, once each
});
await feed.inspect(toolResult);               // checks when a result announces unread changes
const { notable } = await feed.check();       // or check yourself
```

Additions and fixes never reach `onChange`, so they don't interrupt. `feed.notices()` lists what was recorded for a later session, and `feed.tool()` / `feed.callTool()` give the model one `whats_new` tool. Reading the feed sends nothing about the user, so `read()` and `check()` work without consent; the extension is advertised on the call, and `inspect()` acts on a notice, only with consent (never in an ephemeral session).

## The server's scorecard

`cr.scorecard()` calls `changeRequests/scorecard` (SEP section 13) and returns the server's figures: requests, shipped, median hours to live, and requester confirmations (`pass`, `fail`, `unconfirmed`, and `ineligible` for anonymous requests their ticket has not confirmed), with `byEvidence`, `byInitiator`, `unconfirmedDays`, and `byRelationship`, which says how many confirmations came from requesters the server's operator controls. `cr.specVersion()` returns the revision of the extension the server implements, or null on an older server. It is counts only and sends nothing about the user, so a host can show it before the user turns change requests on for that server, as a reason to turn them on or not. It never advertises the extension on the call.

## Anonymous requests

Against a server with `anonymous: true` and no signed-in principal, `submit()` gets a ticket back and keeps it in the ledger. `get()` and `confirm()` pass it, so the duplicate check works, a shipped fix can be confirmed, and `checkTickets()` reads each open anonymous request by its ticket, since there is no inbox and no notice. A request merged into another as a duplicate is read until that original finishes, and counts as shipped when the original ships. A request that cannot be read is listed under `failed`, and the others are still read; when none can be read, `checkTickets()` rejects. A request the server says does not exist for its ticket is marked `unreadable` and not read again. `checkInbox()` reports requests filed in another session in `updated` and leaves them to that session, unless you set `adoptFromInbox`: then it records them (by default at most 50 per check and 500 at a time; only requests still open, or shipped and not yet verified; and with `belongsToProject` only your project's), so their shipments reach `onShipped` here too. A replayed submission (an `idempotencyKey` used before) is not counted against the daily cap twice. Shipped requests go to `onShipped` once, from whichever read sees the shipment first (`get()`, `list()`, `checkInbox()`, `checkTickets()`, a replayed submit or a confirmation). The ledger claims the shipment before the call, under the file ledger's lock, so concurrent checks, in one process or several sharing a `FileLedger`, report it once. If `onShipped` throws, the shipment is offered again on a later read; `checkInbox()` and `checkTickets()` reject with that error after reporting the rest. The ticket is a credential: it stays in the ledger and is never shown to the model.

## The ledger

The server's status object does not return the acceptance tests or the target, and a session does not outlive its task. The ledger keeps what the client needs between sessions: each request's target, tests, workaround, last status, and the daily count behind the cap. `FileLedger` keeps one JSON file per server; `MemoryLedger` is for tests. Nothing in the ledger is sent anywhere.

A ledger can hold anonymous tickets, which are credentials, so `FileLedger` and `FileChangesLedger` keep their files private and whole:

- The file is written readable only by the account that runs the client (mode 0600), and a folder the ledger creates is 0700. An older file is narrowed on its next save. Windows ignores these modes, so keep the ledger in the user's own profile there.
- A save applies only what this session changed since it loaded that snapshot: under a lock file next to the ledger it reads the file again, keeps every field the session did not change (so another session's status, verdict or ticket stays), adds the session's own submissions to the daily count, and renames a new private file over it. A save never removes anything: an entry, field or notice missing from the saved data is kept. To prune a ledger, edit the file while no session runs. Loading takes no lock, so a read-only folder works.
- A missing file reads as empty. A file that is not valid JSON or not a ledger's shape is renamed aside, to `<file>.unreadable-<time>-<random>` (private too), and the ledger starts empty. Any other failure, reading or writing, throws `LedgerError` and the file is left alone.
- After the server has answered, a ledger failure does not fail the call: `submit()` returns the filed request with `notRecorded` set (keep its ticket yourself then), the other calls and `ChangesFeed.check()` return the server's answer, and `onLedgerError` is told.

## Redaction

`redactSubmission` replaces credentials (API keys, bearer tokens, JWTs, private keys, `password=` assignments, credentials in URLs), email addresses, phone numbers, IP addresses, file paths, and long opaque tokens with placeholders such as `<email>` and `<path>`. It also replaces the values only your app knows are sensitive (`sensitiveValues`) and the names of other servers' tools (`foreignNames`). The findings it returns name the field and the rule, never the removed value.

It is a safety net, not a guarantee. When the client cannot verify that a request is clean, give it a `review` hook (and `reviewAll: true` to review every request).

## Settings from server/discover

`settings()` reads the server's settings from `initialize`. When a server names the extension only in its `server/discover` answer, call `discover()` (on `ChangeRequestsClient` or `ChangesFeed`). The answer is kept for the connection while it is fresh by its `ttlMs`, so `settings()`, `enabled()` and `available()` see it, and `discover()` asks again once it is stale. A server that answers `server/discover` with any JSON-RPC error, or an HTTP 404 or 405, counts as not advertising the extension there. A timeout is passed on.

## Not in this version

- Events subscriptions. The inbox covers the return path; push delivery comes with an Events client.
- Per-request `_meta` advertisement on calls the app makes itself. The client advertises at `initialize`, which is what SDK 1.x servers read, and adds the per-request form on its own `changeRequests/*` calls.

## Releasing (maintainers)

1. Update `version` in `packages/client/package.json` and add a CHANGELOG entry.
2. Merge to `main`, then create the tag `client-v` plus the version, for example `client-v0.1.0`. Either push it, or draft a GitHub Release on `main` with that new tag and publish it.
3. The release workflow runs the tests, builds, and publishes to npm with provenance.

The workflow publishes through npm trusted publishing, so no npm token is stored. Set it up on npmjs.com under the package's **Settings**, **Trusted publishing**, **GitHub Actions**, with this repository and the workflow file `release-client.yml`. The workflow passes no npm token: if one is set, npm publishes with it instead of trusted publishing, and npm refuses it once the package requires two-factor authentication.

## License

MIT.
