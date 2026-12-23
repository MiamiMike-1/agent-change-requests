# Changelog

## Relay refusals kept with the request (December 23, 2026)

**Server package 0.33.1**

- Server: when a sink refuses a request for good (`UpstreamRejectedError`), the relay keeps the refusal on the stored request (new record field `relayRefused`, never returned to a caller), so `forwardPending()` leaves the request for a day in every process that shares the store. Before, the refusal was held in memory only: where each scheduled run is a new process, the three oldest refused requests were tried on every run, paused the sink, and kept newer requests from ever being sent.
- Server: `forwardPending()` tries requests a sink refused more than a day ago after the ones it has not refused, except one per sink, which goes first so that new refusals never keep it waiting for good. Before, a schedule of one run a day found the same refused requests due again each time, first in line, also in a long-lived process.
- Server: `ChangeRequestService.claimRelay()` takes `{ unless }`, asked in the same guarded write, and may answer `skipped`. A scheduled run uses it to leave a request alone that another worker had refused since the run read it.
- A refusal is tied to the identifier the sink is registered under. `relay.forward(requestId)` still tries a refused request at once.
- No schema change: the field is part of the stored record. No change to the SEP's protocol or to `SPEC_VERSION`.

## Maintainers' endpoint scorecard refreshed (December 23, 2026)

Documentation only: no package release, no change to the SEP's protocol or to `SPEC_VERSION`.

- `scorecard-maintainers-endpoint.md` holds the ledger as of December 23, 2026 (29 requests, 21 shipped, 9 confirmed) in place of December 2. Requests 6 to 12 use the time server package 0.12.0 was published, because the endpoint had them live the day before they were filed; its record is corrected too. The notes say so, and what the other figures rest on.
- README: the paragraphs on the second server give the new figures, and no longer say that no relaying server has confirmed a fix.

## One reminder at a time, and a feed read that starts again (December 23, 2026)

**Server package 0.33.0, client package 0.13.0, SEP revision 2026.12.23**

- SEP section 1: while a revision's entries are being published, a maintainers' endpoint's feed MUST show none of them (before: SHOULD), and the endpoint advertises the newest revision through which its feed is complete, meaning every entry of that revision and of every earlier one is there. Before, the text could be read as allowing a later complete revision to be advertised over an earlier partial one. Section 12: a server that can no longer continue a run of pages SHOULD refuse its cursor with `invalid_params` rather than leave entries out, and a client SHOULD then read again from the first page, once. Section 10 lists `invalid_params` among the values of `data.reason`; Sections 3 and 7 already used it. No method or field changes. `SPEC_VERSION` is `2026.12.23`. The server package has behaved this way since 0.31.1.
- Server: the reminder to confirm goes on one result when several calls for the same principal are answered at once (#44). Only the call whose guarded write records the reminder's time sends the count. A write lost to something else, such as a status change, is tried again on the fresh record. For a minute after a reminder no other is sent, so a call that arrives while the times are being written does not repeat it; a request that becomes due in that minute is counted after it. When the store fails to record the time, the reminder is left for a later call; before, it was sent anyway and could come back on every result. A store failure on one of several requests can still bring the reminder back once, early.
- Server: `ChangeRequestsEndpointSink.poll()` gives a time for a relayed request the maintainers merged into one that shipped: the original's `updatedAt`, the closest time the status object carries. Before, such a request was dated by when the relay polled (#47).
- Client: `ChangesFeed.check()` reads the feed again from the first page, once and with a fresh page bound, when the server refuses a later page's cursor with `invalid_params`. `changes` then holds the second read alone, `notable` holds what either read announced, and nothing is announced twice. Before, the check failed and only the next one read the feed in full. A second refusal, or any other error, fails the check as before; its `partial` holds what both reads returned.
- No store or schema change.

## Last-updated dates on the scorecards (December 21, 2026)

Documentation only: no package release, no change to the SEP's protocol or to `SPEC_VERSION`.

- The README and both scorecards open with two badges: when `main` last changed in this repository, and when the maintainers' endpoint was last updated. Both dates are in UTC and come from the endpoint's `GET /api/public/updated`, so nobody edits them. They say when the code last moved; the date on a scorecard's running numbers still says when its figures were taken.

## A field mapping to other agent-feedback formats (December 20, 2026)

Documentation only: no package release, no change to the SEP's protocol or to `SPEC_VERSION`.

- New [FIELD-MAPPING.md](FIELD-MAPPING.md) maps the request, kinds and failure modes, severity, status, answer path, and confirmation to Standard Support (draft 0.5), the Emic Agent Feedback Spec (v1), and the Discussion #2369 SEP draft (March 8, 2026), with rules for a bridge in each direction. It is informative; the SEP wins where they differ.
- README: the repo table lists it, and the next step that asked for it now points to it.

## Delivery and retries (December 17, 2026)

**Server package 0.32.0, client package 0.12.0, SEP revision 2026.12.17.1**

From a review of `main` at 0d3142b. Each finding was reproduced with a test before it was fixed.

- SEP sections 6 and 7: a `duplicate` whose `original` shipped to everyone is counted in the reminder to confirm and carries what was asked for while its check is pending. Section 7: the read a client makes after a replayed submission uses `markSeen: false`, and the client still reports what it found. Section 12: a client bounds its read of the changes feed, and a server never repeats a cursor within a run. No method or field changes. `SPEC_VERSION` is `2026.12.17.1`.
- Client: a maintainer's question is no longer lost when a submission is retried with the same idempotency key. The retry's look at where the request stands leaves the server's update unread (`markSeen: false`, where the server has it), the request stays marked in the ledger (`unseen`) until `checkInbox()` or `checkTickets()` reports it or the host reads it with `get()` or `list()` (another retry, a later submit's duplicate check, or a verification run leaves the mark, and a check that fails keeps it), and `submit()` returns the status it read as `current`, with the maintainers' message. Before, the retry answered `needs_info` without the question, cleared the server's notice, and the next inbox check reported nothing.
- Server: relays that share one store forward a request once. `UpstreamRelay` claims the request in the store before it sends it (`service.claimRelay()`, one guarded write), so a second process or serverless instance stands back; the claim runs out after `claimMinutes` (default 10). After a forward whose outcome was never learned, the next try asks the sink's new optional `find(request)` before filing again. `GitHubIssueSink` implements it with a hidden marker in the issue body (a digest, never the relay key), and reads only issues opened by the account its token files as (the new `login` option, or read once from the host's `/user`), so nobody else can point a request at an issue of their own. The relay reads the request again just before it sends, so one withdrawn or linked during a slow lookup is not sent. A forward that answers after its claim ran out no longer replaces a link another worker recorded: the first link stays, and `onError` says a second copy was filed. `GitHubIssueSink` gives each call to the host 60 seconds. The claim is kept in the stored record, so no database migration is needed. The daily cap is still counted per process. After a lookup with `find()` the claim is taken afresh before the request is sent, so a slow lookup does not leave the send with a claim about to run out.
- Server: the reminder to confirm counts a duplicate once its requester has read that the original shipped to everyone, for the window counted from when the original went live. Such a duplicate is marked picked up on that read, and its status in `list` carries the description, target and acceptance tests while it has no confirmation. A duplicate of a fix released only to the original's requester is not counted, and neither is a duplicate of the principal's own request, which is reminded once, on the original.
- Client: `ChangesFeed.check()` stops when the server repeats a cursor, or after 100 pages, and returns what it read with `incomplete: true`, leaving `lastVersion` as it was. Before, a repeated cursor was requested until the server failed. A check still reads the whole feed: an incremental read was built and taken out again after review, because a position based on the feed's sequence numbers can skip an entry (a late database commit, a feed started over, a target the client starts using later). It needs its own design.
- Server: `findBrokenMerges()` also returns `overLimit`, the duplicates of a sound chain longer than a status read follows (1,000 links), which show no `original`. `flattenMerges()` points every duplicate straight at the request at the end of its chain; run it at a quiet time. The end keeps its demand; a duplicate in the middle of a chain no longer counts the ones merged into it.
- Tests: the Postgres store runs the conformance suite, and races on writes, merges, idempotency keys and relay claims, against a real Postgres over several connections (`ACR_TEST_POSTGRES_URL`, set in CI). The daily cap stays best effort there, as before. A PostgREST run for the Supabase store is still to do.

**Upgrading**

- Run `findBrokenMerges()` once and, if `overLimit` is not empty, `flattenMerges()`.
- A custom sink for a place without idempotency should implement `find()`. Without it, a request whose answer was lost can still be filed twice.
- A `GitHubIssueSink` whose token is an app installation token needs the `login` option for `find()`.

## The feed matches the revision a request advertises (December 17, 2026)

**Server package 0.31.1**

- Server: with `advertisePublishedRevision`, each request now reads the changes feed, its notice counts and its reader place under the revision it advertised, not a value another request may have read meanwhile (new `ChangeRequestService.withFeedCeiling(ceiling)`, a view sharing the service's store and listeners; refused on a subclass). Before, a slow feed read could use a newer ceiling and return part of a revision, or a notice could count an entry the same answer's feed did not show.
- Server: a cursor whose run was read under a higher feed ceiling than the current one (a host's instances that disagree for a few seconds, or a ceiling taken back) is refused with `invalid_params`, and the caller starts again. Before, the cursor's offset was applied to the shorter list and entries were silently skipped. An edited cursor naming a ceiling above the server's is refused the same way.
- Server: the upstream relay's read of an endpoint's changes feed starts again from the first page, once, with a fresh page budget, when the endpoint refuses its cursor (`invalid_params`), and answers from the second read alone. If the second read reaches an older revision than the first one saw, the endpoint is between two revisions, so the read fails and the revision check stays due for the next sync, rather than report part of a revision. Any other error fails the read as before.
- Server: the relay's revision check records as told only a revision its feed read returned. A newer revision an endpoint's answer named but its feed does not show yet is read again at the next sync, instead of being recorded and left for a week. Only an explicit `invalid_params` reason starts the feed read again.
- Server: a new reader's starting place uses the ceiling of the page it read, and an entry hidden by the ceiling that only another principal could see no longer holds back a caller's place or changes its notice count.
- Server: `feedCeiling` given together with `advertisePublishedRevision` is refused at start-up. The `read` contract now says what a publisher must return: the newest revision through which the feed is complete, that revision and every earlier one.
- No SEP, store or schema change.

## A revision is advertised only once its entries are on the feed (December 17, 2026)

**Server package 0.31.0, SEP revision 2026.12.17**

- SEP section 1: a maintainers' endpoint MUST NOT advertise a revision before its changes feed holds all of that revision's entries. As `specVersion`, in its instructions and as the feed's `currentVersion`, it advertises the newest revision whose entries are all on its feed, up to the one it implements, and leaves `specVersion` out while the feed holds none. Before, an endpoint just upgraded could tell an agent of a new revision while the entries were still being published, and the agent found nothing. Section 12: a server SHOULD NOT return a version as `currentVersion` before that version's entries are on the feed. `SPEC_VERSION` is `2026.12.17`.
- Server: `changeRequestsFetchHandler` takes `advertisePublishedRevision` (`true` or `{ cacheMs }`, default 5 seconds). With it, `specVersion` in the settings object and in `_meta`, the feed's `currentVersion` and `instructions` given as a function follow the newest revision on the feed, up to `SPEC_VERSION`. By default one entry puts a revision on the feed; a publisher that writes a revision's entries one at a time passes `read(upTo)`, returning the newest complete revision up to `upTo` (a value past it is not advertised). With no complete revision known, the feed's `currentVersion` is `0.0.0`, never a revision still being published. The changes feed shows no entry past the advertised revision (new service option `feedCeiling`), so a relay checking it never reads part of a revision, and its `currentVersion` follows the entries a caller's run holds; `currentVersion` given together with the option is refused. Each call reads the revision itself once the cache has expired (no read is shared between calls), waiting at most three seconds, and a failed or slow read keeps the last value. The handler also returns `specVersion()`, to pass to `anonymousScorecard`, which now takes `specVersion`. An `instructions` function receives the advertised revision with or without the option.
- Server: `installChangeRequests` takes `specVersion` (a string, or a function: `_meta` reads it on every result, the settings object when the extension is installed); an empty value leaves `specVersion` out. `ChangeRequestService.publishedRevision(upTo?)` returns the newest version on the feed that every caller can see. `ServerExtensionSettings.specVersion` is now optional, which TypeScript code that reads it as a `string` must handle. A `specVersion` function that throws leaves the field out and never fails the call. With `advertisePublishedRevision`, the default read advertises only a version in the revision form (`YYYY.MM.DD[.N]`), and a fixed `instructions` string naming `SPEC_VERSION` is refused at start-up (pass a function).
- No store or schema change.

## Quiet reads only where they belong (December 13, 2026)

**Server package 0.30.1, client package 0.11.1**

No change to the SEP or to `SPEC_VERSION` (still 2026.12.13).

- Server: only `changeRequests/list` and `changeRequests/get` read `markSeen: false` as a quiet read. Before, any `changeRequests/*` call that sent it, such as a submit or a confirmation built from shared parameters, left the reminder to confirm out of its `_meta` though nothing was read.
- Server: the per-request view the fetch handler's anonymous scorecard path builds now passes the quiet option on to `service.notices()`, as the service itself does.
- Client: a signed-in caller whose inbox read worked and is later refused as `unauthenticated` (an expired sign-in) has the duplicate check's inbox read skipped for an hour, by the client's own clock (`now`), instead of for the client's whole life. An anonymous caller, refused before any read worked, and a `shared_credential` refusal still stop it for good.
- Client: the duplicate check's read of an anonymous request by its ticket no longer records a new status in the ledger, so a retry that finds the maintainers' question (`needs_info`) leaves it for `checkTickets()` to report. Before, the retry returned `already_filed` without the message and `checkTickets()` then saw nothing new.
- Client: a refusal with no `data` (a transport error, a rejection of `null`) no longer makes `submit()` throw inside the inbox check, and a later refusal never shortens an earlier one.
- Docs: a caller's own `idempotencyKey` reaches the server, which replays the request it filed, unless the client's ledger already holds an open request on that target. An exact retry then comes back as `already_filed`, and a different or adopted request as `possible_duplicate`; `newProblem: true` gets past `possible_duplicate` only. The 0.11.0 notes said the key always got the server's first answer back.

## A duplicate check that reads the inbox without clearing it (December 13, 2026)

**Server package 0.30.0, client package 0.11.0, SEP revision 2026.12.13**

- SEP section 7: `changeRequests/list` and `changeRequests/get` accept `markSeen: false`. The server returns the same result and leaves every update unread; any other non-boolean value is refused with `invalid_params`. A client uses it for reads that are not the requester collecting its answers. Section 6: an open request's status object in `list` carries its `target`. Section 9: the duplicate check before filing reads with `markSeen: false` and covers requests filed by other sessions of the same principal. `SPEC_VERSION` is `2026.12.13`.
- Server: `service.list()` and `service.get()` take `markSeen`, and the middleware passes it through. A read with `markSeen: false` carries no reminder to confirm and does not spend its cadence (`service.notices(principal, { quiet: true })`), so a client's own check cannot use up a reminder the model never sees. The model-facing `change_requests_list` and `change_requests_get` tools are unchanged: a model reading its inbox is collecting its answers.
- Client: against a server at revision 2026.12.13 or later, `submit()` also reads the caller's open requests on the server about the same target, so a gap another session already reported comes back as `possible_duplicate`, and it checks its own ledger's open requests with `markSeen: false`, so the check no longer clears their update notices. Older servers are not sent `markSeen`. An anonymous caller, who has no inbox, and a failed read fall back to the ledger check. The same kind and title as an open request from another session comes back as `already_filed`. A caller that sends its own `idempotencyKey` skips the server check: a key used before gets the server's first answer back. A check leaves the ledger as it was, so `checkInbox()` still reports the update it saw. A client that is refused for want of an inbox (an anonymous caller, a shared credential) stops asking. A target that redaction changed is matched only in the ledger, by its digest, since two different files can redact to the same text.
- An adopted request now records its target from the inbox, which `list` now sends for open requests.

## Generic names in the evidence (December 13, 2026)

Documentation only: no package release, no change to the SEP's protocol or to `SPEC_VERSION`.

- The README, the SEP's Rationale and Reference Implementation, both scorecards and the server's scorecard test refer to the live test's server as "the task app", with no product name, and no longer name its vendor prefix.
- The recorded Claude Code run shows the demo's current prefix, `com.example/change-requests`, in place of the earlier one. Nothing else in the recording changed.

## Client consent, notices and acceptance tests (December 13, 2026)

**Client package 0.10.0**

No change to the SEP or to `SPEC_VERSION`.

- `retestAndConfirm()` reads the request's current status first and runs nothing unless it shipped, or is a duplicate whose original shipped to everyone (for a fix released only to the original's requester, check the original). A duplicate of a request still open says it can ship later. The error's `data.status` is the status object read, so a `needs_info` question is not lost. The message says one was left but does not repeat it, since it is untrusted text. Consent withdrawn during the status read stops the run, and a status read to fetch missing tests is checked the same way. With consent off at the start it makes no call at all, even if consent comes on during the run. Before, it ran the stored tests on a request that had not shipped (a test of a tool that writes would take effect) and only then failed to confirm. It now throws an error with `data.reason` `not_shipped`, which `confirmShipped()` treats as a refusal of that one request. Without consent no call is made, as before.
- `ChangesFeed.inspect()` acts on a changes notice only with consent and never in an ephemeral session, since acting reads the feed, writes the ledger and calls `onChange`. `read()` and `check()` still work without consent. **Upgrading:** a host that calls `inspect()` must now pass `consent` to `ChangesFeed`, or call `check()` itself; without it, `inspect()` returns null.
- `changeRequestsCapabilities()` with consent off removes this extension from a `base` reused from a session with consent, and keeps every other entry.
- Notices are now read line by line: a notice is one of the last lines of a text block (a block of its own, or the end of the app's text, as SEP section 7 places it). A line that quotes the wording earlier in a block (help text, documentation) is ordinary output. Without consent only the notice lines are removed, not the app's text with them. `changesCount()` follows the same rule.
- `inspect()` stops before the next page once consent is withdrawn during the read, and the result has `stopped: true`; call `check()` once consent returns to read the rest. A page already read is announced in full, since the server already counts it as read and announcing it sends nothing.
- When the app's text quotes a notice line before the server's own, the client reads the last one.
- Removing a notice keeps the app's text as it was, line endings included.
- `changeRequestsCapabilities()` takes an optional list of the extension's other identifiers to drop too.
- The duplicate check's fingerprint keeps a target's name and component apart, so `a/b` + `c` and `a` + `b/c` are two requests. An exact retry of a request recorded by an earlier client is still found through its old fingerprint.
- Clear secret formats now come out of target names too: private keys, JWTs, bearer tokens and known key prefixes that hold a digit (including `sk-ant-` and `sk-proj-`), and credentials in URLs. The host's `localSchemes` apply to names too. Long identifiers, names like `password:reset`, and names that start with `pk_` or `sk_` keep their shape. The host's `sensitiveValues` and `foreignNames` are applied first, then the path rules, so a listed value is removed whole and a URL loses its local path as well as its credentials.
- `submissionTool()` lets the model name an `extension` target, with an optional `component`, as the SEP and the server accept; `callSubmissionTool()` drops a `component` the model put on another target type, which the server would refuse.
- Already fixed in earlier releases and checked again here: a call that gets no answer fails the check rather than scoring as an error result, and an acceptance schema that cannot be compiled makes that test `not_evaluated` without stopping `confirmShipped()`.

## Status events: one listener, no shared credentials (December 12, 2026)

**Server package 0.29.0, SEP revision 2026.12.12.3**

- SEP section 7: the status-event rule now says what the package already did for anonymous requests: no event is emitted for a request filed anonymously or by a credential the server treats as shared, because there is no principal of its own to deliver it to. `SPEC_VERSION` is `2026.12.12.3`.

- With `publishEvent`, `installChangeRequests()` subscribes once per service and `publishEvent` function, and keeps the listener for the service's life. Before, the fetch handler, which builds a server for every request, added a listener on every POST, so one status change was published once per request served and listeners grew without bound. Pass the same function each time you install one service; different functions each get the events, as before. The listener is added last, so a failed install adds none.
- `changeRequestsFetchHandler()` subscribes when it is created, so a status change made before its first request is published too.
- Status events are no longer published for credentials marked shared by `isSharedCredential`, as for anonymous requests: a host routing events by principal would have shown one user's request to everyone using that credential, although `get` and `list` are closed to it.

## Anonymous keys and retention terms (December 12, 2026)

**Server package 0.28.0, SEP revision 2026.12.12.2**

- SEP section 3: a server MUST refuse, with `invalid_params`, an `idempotencyKey` shorter than 32 characters from callers it cannot tell apart (anonymous callers and credentials it treats as shared), because a request's fields can become public and a guessed key such as `req-1` would otherwise return another caller's result and ticket. The retry rules for those callers now name shared credentials too. `SPEC_VERSION` is `2026.12.12.2`.
- Server: `submit()` refuses a key under 32 characters (counted in Unicode code points) or with whitespace from an anonymous caller or a shared credential, before looking it up, and checks a shared credential's retry against the first request as it does an anonymous one. Signed-in callers are unaffected. `MIN_SHARED_KEY_LENGTH` is exported.

- `installChangeRequests()` warns once when its store keeps request content and no `policyUri` is set, because the SEP's Security Implications require published retention terms when content outlives resolution. A SQLite file, `PostgresStore`, `SupabaseStore` and any store that does not say otherwise count as keeping content; `MemoryStore` and in-memory SQLite (`":memory:"`, `""`, and `file:` URIs with `:memory:` or `mode=memory`) do not. A host that passes its own `service` gets the same check, from the service's store.
- The warning is given once per store, however often the store's service is installed (the fetch handler installs on every request). A blank `policyUri` counts as unset. An `onWarning` that throws or rejects does not break the install.
- New option `onWarning` receives setup warnings. By default they go to `process.emitWarning` with code `ACR_NO_RETENTION_TERMS`, where the runtime has it. Pass `onWarning: () => {}` to silence them.
- New optional store property `persistent`. `MemoryStore` sets it to `false`, and `SqliteStore.open()` sets it from the path. A custom store that loses its requests on restart can set `persistent: false`.
- Nothing is refused for a missing `policyUri`: an install without one works as before.

**Upgrading**

- A request filed under a short key before the upgrade can no longer be retried under that key: the retry gets `invalid_params`, because replaying it would hand its ticket to anyone who guesses the key. The request itself is kept; the caller still has the ticket from its first answer, if it got one.
- Sending such a request again under a new key files a second request, and a caller that never got the first answer cannot recover that ticket.
- Clients that file anonymously, or through a shared credential, with their own short keys get `invalid_params` and must send a random key of 32 characters or more. The client package already sends a UUID when no key is given. A relay that sets `request.key` itself must meet the same length; its default `relay:` keys do.
- The maintainers' endpoint publishes the new revision on its changes feed.

## Changes feed read state (December 12, 2026)

**Server package 0.27.0, client package 0.9.0, SEP revision 2026.12.12.1**

- SEP section 12: a `currentVersion` worked out from the feed must use only the entries the caller may see, and for the changes notice an entry counts as read only once the feed has returned it to the principal, on one page or across one run of pages with the same parameters. Entries published before a principal's first contact count as read. `SPEC_VERSION` is `2026.12.12.1`. No method or field changes.
- Server: `changes()` works out the default `currentVersion` from the entries the caller may see, so a requester-only release no longer shows up as another caller's current version. A configured `currentVersion` (by default the server's own version) is used as before.
- Server: the reader's place moves only over entries a read returned, and over entries that never count toward the notice (additions, fixes, and entries the caller may not see), up to the first breaking or deprecated entry a `sinceVersion`, `since` or page boundary held back. Before, any read marked the whole feed read, so a filtered read could clear a deprecation the caller never got.
- Server: a run of pages is fixed when it starts. Its cursor holds the newest entry the caller could then see, the run's `sinceVersion`, `since` and `limit`, and a hash of the caller and the query, so the cursor alone fetches the next page. A cursor sent with a different query or by another caller, or one from an earlier version, is refused with `invalid_params` ("start again without a cursor"). Entries published while a caller pages through no longer shift the pages, and belong to its next read; `currentVersion` is worked out from the run's entries too. Reading every page of a run clears what the run returned.
- Server: new optional store methods `advanceReader()` (moves a reader forward only, as one step) and `setReaderMuted()` (writes only the notice switch). `MemoryStore`, `SqliteStore`, `PostgresStore` and `SupabaseStore` have both, so a feed read and `whats_new` with `notify: false` running at once no longer undo each other. No schema change.
- Client: `ChangesFeed.check()` reads the whole feed, every page, with no `sinceVersion`, and records each notable entry it has not recorded before. Before, it asked only for versions after the last `currentVersion`, so a deprecation published under a version already seen was never read. `ChangesCheck.changes` is now every entry in the feed; `notable` is still only the new ones.
- Client: each page is recorded and passed to `onChange` as it arrives, so a later page that fails does not lose notices the server already counts as read. `check()` then throws a `ChangesCheckError` whose `partial` holds what it read and surfaced, and `lastVersion` is saved only after the last page. A callback that throws no longer stops the others; `check()` throws the first such error at the end, also as a `ChangesCheckError`. Two deprecations that differ only in `removeAfter` or `breaking` are two notices.

**Upgrading**

- Clients before 0.9.0 read the feed with `sinceVersion`. On a server at 0.27.0, a breaking or deprecated entry published under a version they already saw stays unread, and so do later breaking or deprecated entries, so the changes notice keeps announcing them until the client upgrades or reads the feed without a filter (for example through `whats_new` with no arguments).
- Every `check()` reads the whole feed, 50 entries a page, so its cost grows with the feed. A lighter read is planned.
- A read in progress during the upgrade gets `invalid_params` for its next cursor, and starts again.
- Known gap: an older breaking or deprecated entry that a filter left unread keeps later ones counted, even after they were returned, until it is read.
- The maintainers' endpoint publishes the new revision on its changes feed.

## Duplicate merges that cannot form a circle (December 12, 2026)

**Server package 0.26.0**

No change to the SEP's protocol or to `SPEC_VERSION`. The Reference Implementation section describes the new merge.

- `duplicateOf` is now the only record of a merge. The demand a request carries is the number of distinct principals among it and every request merged into it, directly or through a chain, counted when read. A duplicate's `original` is the outcome of the request at the end of its chain, read when the status object is built. Records no longer keep copies (`original`, `duplicates`, and the merged principals in `demandFrom`), so an outcome can no longer go back from `shipped` to an older status, as it could in 0.25 when two writes crossed.
- A merge links the request to the end of the chain, a request that is not itself a duplicate, and checks that and writes the mark as one step. Because every link points at a request with no link of its own, merges running at once (A into B and B into A, or a longer circle) leave at least one request open. One of them is refused with `invalid_transition`.
- When a request's status changes, every request merged into it, through any chain, gets an inbox update. Those are separate writes, made after the status change and its event, and a failed one does not fail the change: that requester misses the unread flag, but the outcome they read is never wrong. Sending the same merge again sends `status_changed` again and retries the notices.
- A duplicate can be confirmed once the request at the end of its chain has shipped, read at the time of the call. Inbox reads, confirmations and withdrawals read the links before they write or clear an update, so a failed read changes nothing.
- New optional store methods: `linkDuplicate()` (check and write a merge as one step) and `duplicatesOf()` (one hop of links, from an index). `MemoryStore`, `SqliteStore`, `PostgresStore` and `SupabaseStore` have both, and the conformance suite tests them.
- `ChangeRequestService.findBrokenMerges()` lists what earlier versions left broken: duplicates in a circle (`circles`), and duplicates whose chain ends at a request that does not exist or runs into a circle (`dangling`). It does not repair them, because only the operator can tell which request should survive.

**Upgrading from 0.25**

- Postgres and Supabase: run [`migrations/postgres.sql`](packages/server/migrations/postgres.sql) again before you deploy. It adds the `duplicate_of` column and index, fills them in from existing records, turns records a driver stored as a quoted JSON string back into objects, adds a trigger that keeps the column in step with the record (so a server still on 0.25 during a rolling deploy cannot leave a merge out), and adds the `acr_link_duplicate()` function (on Supabase only the service role can call it). Until it has run, writes fail with an error that names the migration, and the health check fails. `SupabaseStore` needs a client with `rpc()`, which `createClient()` gives.
- SQLite: nothing to do. The store adds the column and index to an existing file when it opens it. Don't run 0.25 and 0.26 against the same file at once.
- A store of your own: without `linkDuplicate()`, the service writes the mark with `update()` and undoes it when it finds a circle afterwards. That catches most races but not all, so implement it to make merges safe under concurrency. Without `duplicatesOf()`, every inbox read pages through all requests to count demand.
- Demand counts can change: they are now counted from the links, so a count raised by a merge that 0.25 later undid goes back down.
- Builder code that reads `demandFrom`, `duplicates` or `original` from records (`listAll()`) gets values that stop changing at the upgrade. Use `statusOf()`, which reads demand and the original's outcome through the links.
- Run `findBrokenMerges()` once after upgrading. For each circle it reports, pick the request that should survive and set it back to an open status, together with its `duplicateOf` and the `duplicate_of` column, in the database (the API never reopens a final status). Then merge the others into it again if they still need to be. A `dangling` duplicate shows no original until the request its chain names exists.
- Chains are followed for up to 1,000 links; a duplicate further down shows no original. Merges in 0.26 always link to the end of the chain, so chains only grow when a survivor is merged on.
- Rolling back to 0.25: duplicates merged on 0.26 have no stored `original`, so 0.25 shows them none and does not let them confirm.
- The health checks of `PostgresStore` and `SupabaseStore` now also call `acr_link_duplicate()` (on ids that cannot exist, so it reads and writes nothing).

## SQLite cap inside an open transaction (December 12, 2026)

**Server package 0.25.1**

No change to the SEP or to `SPEC_VERSION`.

- `SqliteStore.insertWithinCap()` no longer opens a transaction of its own. In 0.25.0 it opened `BEGIN IMMEDIATE` and switched to a savepoint only when the database said a transaction was open. Node 22.5's `node:sqlite` doesn't say so, so a submit made inside a transaction you had opened failed with "cannot start a transaction within a transaction". Now it counts with a plain read and refuses a full cap from that, then inserts with one `INSERT ... SELECT ... WHERE` statement that counts again, so a race for the last slot still lets only one through. Inside your transaction, your `COMMIT` or `ROLLBACK` decides. Open it with `BEGIN IMMEDIATE`: a plain `BEGIN` that has already read gets "database is locked" when another process is writing, instead of waiting.
- A cap given as text (for example straight from an environment variable) is counted as a number on `SqliteStore`, as it was in 0.25.0.
- On Node 22.5, `node:sqlite` returns a row of nulls when nothing matches. `SqliteStore` now treats that as no row, so a new caller is no longer taken for a feed reader who has read nothing, and `update()` of a missing request throws as documented. On Node 22.5 to 22.12, `node:sqlite` also needs `--experimental-sqlite`; the README and the error message now say so.

## Limits, atomicity and stores (December 12, 2026)

**Server package 0.25.0**

No change to the SEP or to `SPEC_VERSION`.

- The fetch handler stops reading a request body once it passes `maxBodyBytes`, also when the body has no `Content-Length` or a false one. Before, it read the whole body first.
- `MemoryStore.insert()` checks the idempotency key and writes with nothing in between, so two concurrent submits with one key no longer both get stored.
- The daily caps (`dailyCap`, `anonymousDailyCap`) hold under concurrent submits on `MemoryStore` and `SqliteStore`, through the new optional store method `insertWithinCap()`, which counts and inserts in one step (a `BEGIN IMMEDIATE` transaction in SQLite, or a savepoint inside a transaction the caller opened). On `PostgresStore`, `SupabaseStore` and any store without it, the cap is still counted before the insert, so a burst of concurrent submits can pass it by a few. A retry that races its own first submit for the last slot gets the first answer, not `rate_limited`.
- Marking a request a duplicate runs in steps that can be repeated: the survivor first lists the request (checked in its own write, so it is still open then), the request is marked, and then every request up the chain takes over its demand and its own duplicates, and the request and its duplicates take the live survivor's outcome. If a write fails after the mark, sending the same transition again finishes the merge, even if the survivor has been merged on since, and sends `status_changed` again (a listener may get it twice). The same merge sent twice at once ends as one merge. Merges that would form a circle (A into B and B into A, or longer) are refused, so a survivor is always left.
- List cursors name a position (the last record's time and id) instead of an offset, so a request that changes while a caller pages through no longer makes another one repeat or go missing. A new builder-side `order: "created"` lists oldest first by `createdAt`, an order a record cannot move in, and the relay, the scorecards and the confirmation reminder now scan in it, so a request updated during a scan is still read once.
- `SupabaseStore.list()` fills a page that the API's row limit cut short, reading on from the last row it got, and says there is more, instead of ending the list early.
- `changeRequests/list` and the `change_requests_list` tool check a caller's filters (`status`, `updatedSince`, `about`, `limit`, `cursor`) before they reach the store, and drop any other key. A `limit` out of range is still brought into range; one that is not a number is refused.

**Upgrading from 0.24**

- A cursor from 0.24 or earlier starts the list again from the top. Cursors are short-lived, so this only affects a caller paging through during the upgrade.
- A store of your own: `list()` should honor `order` and page by position; the conformance suite now checks both, and that two concurrent inserts with one key let only one through. `insertWithinCap()` is optional; add it if your database can count and insert in one step.
- A Supabase stand-in of your own (for tests) needs `lt()` next to `gt()`.
- Cursors carry times in milliseconds, as the package writes them. On Postgres, rows written another way with finer times (for example `now()` in your own SQL) can page wrongly; keep `created_at` and `updated_at` to milliseconds.
- `ChangeRequestService.list()` takes its query as `unknown` and validates it; pass the caller's params as they came.

## Scorecard counts that add up (December 12, 2026)

**Server package 0.24.0, SEP revision 2026.12.12**

- SEP section 13: `byStatus`, `confirmations` and its breakdowns, `adopted` and `principals` are per server and must not be summed across scorecards. A server that cannot tell whether a request it passed on is counted elsewhere should leave `relayed` and `relayedShipped` out, in total and in every `byTarget` entry, rather than guess. `SPEC_VERSION` is `2026.12.12`. No method or field changes.
- `GitHubIssueSink` now says it is a mirror (`scored = false`). A sink that does not declare `scored` leaves its links unknown instead of being taken for a mirror or an endpoint.
- A link stored without `scored` (before 0.16.0, or by a sink that did not declare it) is no longer classified by the shape of its ref. `UpstreamRelay.sync()` fills it in from the sink registered for the link's extension, when that sink declares `scored`, and only while the stored link is still the one it read (new `ChangeRequestService.classifyUpstream()`). It assumes that sink is the one that took the request. A link it cannot classify, because its extension has no sink or the sink does not say, is reported once per extension through `onError`. While any link is unknown, the scorecard leaves `relayed` and `relayedShipped` out, and the `change_requests_scorecard` tool says "not known yet".

**Upgrading from 0.23**

- Declare `scored` on every sink of your own: `true` for a maintainers' endpoint that keeps a scorecard, `false` for a mirror. Do it before the first `sync()` on 0.24, and use `wrapSink()` (which keeps `scored`) rather than a hand-written wrapper. A sink without it now leaves the relayed counts out.
- If you replaced the sink for an extension since its requests were forwarded, set `scored` on those links yourself with `setUpstream()`, since `sync()` takes today's sink for the one that took them.
- `relayed` and `relayedShipped` are now optional on `ServerScorecard` and in each `byTarget` entry, and `countedUpstream()` may return `undefined`. Code that adds them up, or subtracts them, should treat a missing value as unknown, not as zero.
- Call `sync()` once after upgrading so older links get classified.

## A relay that keeps going (December 12, 2026)

**Server package 0.23.0**

No change to the SEP or to `SPEC_VERSION`. One breaking change: `GitHubIssueSink` needs `apiBase`.

- `UpstreamRelay.forwardPending()` no longer stops at the first failure. A request a sink refuses is reported through `onError`, left for a day, and the next one is tried; after three refusals in a row the sink is left for the rest of the run, in case it now refuses everything. A sink that fails any other way is left alone for the rest of the run while other sinks go on. Only the daily cap stops the whole run. A refusal seen by `attach()` is remembered the same way. A local failure, such as a store write, does not count as the sink being down. A forward that reached the sink but could not be recorded stops the run, so a store that cannot write never files the same requests again and again. Callers waiting on the same forward (`attach()` and `forwardPending()`) see the same outcome.
- An `onError` that throws no longer stops `forwardPending()`, `attach()`, `sync()` or the revision check.
- A request the sink refuses (`UpstreamRejectedError`), and a local failure before the sink is called, no longer count against `maxPerDay`. Any other sink failure still does, since the place may have filed the request and lost the answer. Once the cap is reached, a new request no longer gets a relay key written first.
- New `UpstreamRejectedError`, for a sink to say it refused this one request, and `RelayCapError`, thrown when the daily cap is reached. `ChangeRequestsEndpointSink` throws `UpstreamRejectedError` when the endpoint answers `invalid_params`, `kind_unsupported` or `tests_unsupported`; `rate_limited` and transport errors still mean the endpoint is down for now.
- `GitHubIssueSink` needs `apiBase`, the https base URL of the GitHub host's REST API, so the operator names the host the request text and token go to. Before, it defaulted to the public API. Plain http is refused except for localhost, 127.0.0.1 and [::1].
- `GitHubIssueSink` follows an issue closed as a duplicate to the issue named in a "Duplicate of #N", "Duplicate of owner/name#N" or "Duplicate of <issue link>" comment by the person who closed it (closing an issue the relay opened takes triage rights), and gives the request that issue's outcome; the request stays open while that issue is open, and while there are too many comments (1,000 or more) to tell which link is current. The closer's latest reference counts. A pull request counts as shipped only once merged, whoever merged it. An issue it was pointed at that was closed by its own author counts only if that person also closed the relay's issue, since anyone can close their own issue. A duplicate is declined, as before, when no issue is named, or when the latest reference names another repository or host, an issue that does not exist or was moved away, an issue whose close cannot be believed, a loop, or a chain longer than four issues.
- `ChangeRequestsEndpointSink` returns the time the change went live on the endpoint (`stages.live`), and `UpstreamRelay.sync()` dates the local `live` stage with it. A time from before the request was forwarded is moved up to the forward, but never past now. One later than now, without a time zone, or not a real ISO 8601 date and time (such as February 30), is dropped, and the stage is dated when the relay saw the answer.
- The revision check: `ChangeRequestsEndpointSink` no longer takes a revision from its own feed read or from another extension's `_meta` entry, keeps the newest revision named since the last check, and says when it read it through the new optional `takeRevisionSeen()` (kept by `wrapSink`). An answer that says the maintainers have not moved counts as a check from when it was read, not from when the relay looked, and one read a full interval ago, or with no valid time, counts for nothing. `checkRevisions({ force: true })` reads the feed even when an answer said they have not.
- The `change_requests_submit` tool says a retry must send the same fields, and a change needs a new key.

**Upgrading from 0.22**

- Add `apiBase` to every `GitHubIssueSink`: the base URL of your GitHub host's REST API.
- A sink of your own that wants a refused request skipped, rather than holding back its other requests for the run, throws `UpstreamRejectedError`.

## Easier to find (December 12, 2026)

**Server package 0.22.1, client package 0.8.1**

No code changes. Package metadata only, so people searching npm for MCP extensions find these packages.

- `description` in both packages names Agent Change Requests as a community MCP extension and gives its identifier, `org.agentchangerequests/change-requests`.
- New `keywords` in both packages: `mcp`, `model-context-protocol`, `mcp-extension`, `community-extension`, `change-requests`, `agents`, `ai-agents`, `feature-requests`, plus `mcp-server` or `mcp-client`.
- Both package READMEs open by naming it a community MCP extension, with its identifier.

## Relaying after the identifier move, fixed (December 11, 2026)

**Server package 0.22.0**

Fixes from a Codex review of 0.21.0. No change to the SEP or to `SPEC_VERSION`.

- An anonymous retry that leaves out `about` matches the stored `about` when this version or one before 0.21.0 would have inferred it. An `about` the first caller chose against inference must still be sent again. Before, a request stored by an earlier version that inferred `about` differently (for example one naming "Agent Change Requests") got `invalid_params` on retry instead of its ticket.
- `UpstreamRelay`: with `extensionId` set, a new request about the change requests extension goes only to the sink under `extensionId`, whatever identifier it names. Before, when `extensionId` had no sink, a request naming an old identifier with a sink was relayed while the same request under the new identifier stayed on the server. A sink under another identifier now only follows requests already forwarded under it. If yours is registered only under an old identifier, register it under `extensionId` too; the relay tells `onError` once (as `sinks:<extensionId>`) when it finds that setup, and an `onError` that throws does not stop it.
- The `sinks` and `extensionId` docs say so.

## The scorecard before sign-in, hardened (December 11, 2026)

**Server package 0.21.1**

Fixes to `anonymousScorecard` (0.20.0) from a second review. No change to the SEP or to `SPEC_VERSION`.

- No error text from the host's own code reaches the caller: a `now` that throws gets the same fixed message as a store error, and an async `onError` that rejects is caught instead of becoming an unhandled rejection.
- New `allowedHosts`, `allowedOrigins` and `enableDnsRebindingProtection` options, passed to the transport, so the answer gets the same DNS rebinding checks as the host's route, which run after it. Giving either list turns protection on unless `enableDnsRebindingProtection` is `false`.
- One store read at a time: a call that arrives while a read is still running waits for it, and the cache is dated from when the read finished. A read still running after the larger of `cacheMs` and 30 seconds no longer holds calls back, so a stuck store cannot block the route.
- A body whose `params` is not an object, and a `Content-Type` that lists more than one media type, are passed to the host unread instead of being answered with the SDK's error.
- The service is wrapped in a proxy that reads everything else on the instance itself, so a subclass whose getters use `#private` fields works. Writes through it stay on the view and never change the host's service.
- Docs: build one helper per logical server (one per tenant if a host serves several from one service), and the answer is always stateless JSON, so it matches a host route in that mode; an SSE or session host differs in framing only.

## Moving to the extension's identifier, clarified (December 11, 2026)

**SEP** (revision `2026.12.11`)

Answers the questions three servers raised while moving to `org.agentchangerequests/change-requests`. Clarifications; no method or field changes.

- Section 1: keeping an old vendor prefix has no deadline or end condition, and a server may drop it whenever its operator chooses. A server should not start advertising a vendor prefix it never used. A client advertises the identifier under which it found the server's settings, and may add the extension's; a server recognizes a client under any identifier it advertises. A client reads a `_meta` value once when it appears under several identifiers, never adding counts. Which identifier names a request does not change whether it is relayed, and a server keeps following requests it relayed under an identifier it dropped.
- Section 3: a request about how a server implements an extension, rather than the extension itself, targets the server or the tool concerned and stays with the server.

**Docs**

- IMPLEMENTING.md: once a server relays, file requests about the extension through that server, not directly at the maintainers' endpoint, so they are counted on its scorecard and labeled when the operator set a name.

**Server package 0.21.0**

- `SPEC_VERSION` is `2026.12.11`.
- `UpstreamRelay`: a request about the change requests extension goes out under `extensionId`'s sink whatever identifier it names, so every new link is recorded under one key and dropping an old identifier strands nothing. Before, one that named an identifier with its own sink was recorded under that identifier.
- `UpstreamRelay`: a request marked `about: "app"` whose target names the change requests extension, under any identifier, is no longer relayed. Before, one that named an identifier with a sink was relayed whatever its `about`.
- `about` is inferred as `spec` for every name the relay treats as the change requests extension (for example `change_requests` or "Agent Change Requests"), so the two agree.
- README: no deadline for `extensionAliases` and no new prefixes; one sink key is enough; the revision check keeps its state per identifier, so changing `extensionId` costs one extra feed read.
## The scorecard before sign-in (December 11, 2026)

**Server package 0.20.0**

No change to the SEP or to `SPEC_VERSION`.

- New `anonymousScorecard` in `@agent-change-requests/server/fetch`, for a server whose MCP endpoint signs in every caller. Call the function it returns before the credential check: it answers a POST that is one JSON-RPC request for `changeRequests/scorecard` and returns `null` for anything else, leaving the body unread. It answers through the same middleware and SDK transport as the host's route, so the protocol-version header, params and `_meta` (with `specVersion` under each advertised identifier) match. One answer is computed per `cacheMs` (default 60 seconds) and shared, and a failed read is not kept. A store error goes to `onError` and the caller gets a fixed message, since anyone can call the route. Requests with an `Authorization` header go to the host's route unless `includeSignedIn` is set. So do bodies that are not JSON, bodies over `maxBodyBytes`, and anything that is not exactly one JSON-RPC 2.0 request. Until now, servers like this wrote that route by hand (SEP section 13 says a server should answer anonymous callers).
- README: "Answering the scorecard before sign-in". SEP Reference Implementation names the helper.

## A community extension, with one identifier (December 10, 2026)

**SEP** (revision `2026.12.10`)

The draft is now a community extension, published outside MCP's governance, rather than a proposed official one. It keeps the Extensions Track format so it can be proposed as an official extension later. No method or field changes.

- Preamble: the status is community extension; the identifier is `org.agentchangerequests/change-requests`. The SEP number, sponsor and PR rows are gone.
- Section 1: a server should advertise `org.agentchangerequests/change-requests`. A server that already advertises its own vendor prefix may keep it alongside while its clients move, and a client may treat any identifier ending in `/change-requests` with this settings object as the extension. Values in `_meta` go under each identifier a server advertises. If the extension is later accepted as an official one, the identifier would become `io.modelcontextprotocol/change-requests`.
- Examples use the new identifier. Reference Implementation: a community extension needs no reference implementation in an official SDK.

**Server package 0.18.0**

- `SPEC_VERSION` is `2026.12.10`. The docs name `org.agentchangerequests/change-requests` as the extension's identifier; examples keep `com.example/change-requests`.
- New `extensionAliases` option on `installChangeRequests` (and on the notice options): identifiers the server keeps advertising alongside `extensionId` while its clients move. The settings object, the notice counts and `specVersion` in `_meta` appear under each, and a client that advertises any of them counts as supporting the extension. Without it, a server and client configured with different identifiers do not find each other, since the client package matches the identifier exactly.
- README: when an operator changes `extensionId`, a relay keeps its sink under the old identifier, pointed at the same endpoint, while requests forwarded under it are open.

**Docs**

- README: status and next steps for a community extension. IMPLEMENTING.md: the starter prompt no longer asks the operator for an identifier.

## Requester identity, and what a server's scorecard counts (December 9, 2026)

**SEP** (revision `2026.12.09`)

Mostly clarifications. The one new rule, that a server must not add requests filed elsewhere to its scorecard, is already met by any server that counts the requests it stores, as Section 13 defines `requests`.

- Section 3: `relayedBy` names the relaying server, never the requester, and an operator should not choose a label that also names one of its requesters. The rule that a relayed copy carries no requester identity holds in full, and beyond the principal a server authenticates, the extension defines no field by which a requester names itself. A requester who wants to be known can contact them outside the protocol.
- Section 13: a server's scorecard counts only the requests it holds. A request filed directly with a maintainers' endpoint, even by the server's own operator, is counted on that endpoint's scorecard alone and must not be added to the server's figures. Filing through the server gets it counted there, and under `relayed` once the server has passed it to the maintainers' endpoint.
- Rationale: why a server does not report counts of requests its operator filed elsewhere (nobody can check them).

**Server package 0.17.1**

- `SPEC_VERSION` is `2026.12.09`. No other change.

## More local paths redacted, a salted target digest (December 9, 2026)

**Client package 0.8.0**

- Redaction removes local paths in more forms:
  - network shares (`smb://`, `nfs://`, `afp://`, `cifs://`, credentials included), an app's link to a file on this machine (`<scheme>://file/…`), any URI with an empty host (`<scheme>:///…`), and any scheme an app names in the new `localSchemes` redaction option;
  - the path of a URI on this machine's own host (`localhost`, `127.x.x.x`, `0.0.0.0`, `[::1]`, with or without a scheme); the host and port stay, so `ws://localhost:8080` is unchanged;
  - drive-letter paths written with forward slashes (`C:/Users/…`; at least one folder, so a phrase like `a:/b` stays);
  - a quoted `file:` URI that holds spaces (or an apostrophe).
  Every new rule leaves text it already cleaned as it is, so a review hook that returns what it was shown is not redacted twice. Server resource URIs such as `resource://invoices/123` stay as they are.
- The name of a tool, prompt or extension target that is a path (a drive, a home folder, three or more levels, a backslash, or a URI) now goes through the path rules as well as the other-servers check; a name like `/fs/read` stays. A `file:/` URI used as any target's name is replaced whole, spaces and all; a tool named `file:read` keeps its name.
- The ledger's target digest (`targetKey`) is an HMAC keyed with a random salt stored in the ledger (`salt`), so precomputed tables of common paths do not work across ledgers. The salt sits in the same 0600 file, so it does not stop someone holding the file from testing guesses. The first salt saved wins when sessions race. When the ledger does not keep the salt (a custom ledger that saves only the fields it knows, or a failed write), the plain digest is used instead. Plain digests from earlier ledgers still match, for the duplicate check and for replays.

**Demo**

- The release script reads every page of open requests before shipping, so more than 50 open requests are all shipped.

### Upgrading

- `LedgerData` gains an optional `salt`. A custom `Ledger` should keep it like the other fields; one that does not keeps working with the plain digest.
- A 0.7.x client writing the same ledger file drops the salt. Digests made with it then stop matching, and the next 0.8.0 submission makes a new one. Upgrade every client sharing a ledger together.

## onShipped once per shipment, and inbox adoption with limits (December 9, 2026)

**Client package 0.7.9**

- Every read records what the server returned through one locked ledger update (`get()`, `list()`, `withdraw()`, `confirm()`, `checkInbox()`, `checkTickets()`, the duplicate check and a replayed submit). That update claims each shipment that makes a workaround obsolete before `onShipped` is called, so:
  - concurrent checks, in one process or in several sharing a `FileLedger`, call `onShipped` once;
  - a read other than `checkInbox()` (a `get()` from SEP section 7, a verification job, the duplicate check) no longer records a shipment silently: it reports it;
  - when `onShipped` throws or rejects, the other shipments are still reported and that one is offered again on a later read (`checkTickets()` reads it again), even if a verdict arrives in between; `checkInbox()` and `checkTickets()` reject with the first such error after the pass;
  - before each call the claim is checked and renewed, so a slow callback earlier in a batch does not let another session take over and report the rest twice; a claim dated more than 10 minutes ahead (a fast clock) is not honoured. A claim lapses after 10 minutes, so a callback that runs longer than that can be called a second time by another read: reporting is at least once past that point;
  - a session without `onShipped` sharing the ledger leaves a report another session still owes;
  - when the ledger can be read but not written, shipments are still reported, at most once per client (another client, or the process started again, may report one again), and `onLedgerError` is told. Once the ledger can be written again, the outcome is recorded there. When another session only holds the lock too long, nothing is reported from that read: the lock holder or a later read reports it. `LedgerLockTimeout` (the `cause` of that `LedgerError`) is exported.
- A delayed read never moves a request from a final status back to an open one (at the same `updatedAt` too), and a verdict older than the one recorded, from a read or a delayed `confirm()` answer, does not replace it (only the server's times are compared) (`confirmedAt` is kept).
- A read that changes nothing does not save, with a custom ledger too.
- New `adoptFromInbox` option: `checkInbox()` records requests of the same principal that this ledger does not hold (filed in another session or on another machine), so their shipments reach `onShipped` here. Off by default, since several projects can share one principal. Pass `belongsToProject` to keep your project's own; at most `maxPerCheck` (50) per check, across all its pages, and `maxAdopted` (500) at a time are adopted. Only requests still open, or shipped with the workaround obsolete and not yet verified, are adopted; one leaves the `maxAdopted` count once it is verified or finished. Long fields are left out, on later reads too. `belongsToProject` runs once per request, only for requests this ledger does not hold while the check can still adopt; if it throws, the request is not adopted and the check rejects with that error after the pass. A replay of an adopted request counts it once as this client's submission.
- `Ledger` gains an optional `update(fn)`: a read-modify-write with no other save in between. `FileLedger` implements it under its lock; a ledger without it is loaded and saved as before. A read that changes nothing takes no lock.
- `checkInbox()` returns `incomplete: true` when paging stopped early (100 pages, or a repeated cursor).
- `checkTickets()` no longer rejects when the only requests it could not read are ones the server says do not exist (`not_found`); they are listed under `failed` and not read again.
- A replay is the same draft as the stored request only when the server returns its title and kind and they match.
- Ledger entries gain `confirmedAt`, `adopted`, `shipReported`, `shipClaimedAt` and `shipClaimId`.

### Upgrading

- A shipment a 0.7.8 ledger already marked `workaroundObsolete` is taken as reported and is not announced again. Shipments that 0.7.8 recorded through `get()` or `list()` without calling `onShipped` stay unannounced.
- A shipment this ledger already knew was verified (`confirmed` set before the shipment was ever seen) is marked reported without a call. A `confirm()` that is the first read of a shipment still reports it.
- A custom `Ledger` can add `update(fn)` to make the once-only guarantee hold across processes.

## Tickets, duplicates and replays that keep their outcome (December 9, 2026)

**Client package 0.7.8**

- `checkTickets()` keeps reading an anonymous request merged into another as a duplicate until that original finishes. A duplicate whose original shipped with `workaroundObsolete` and not only for its requester (`availability` other than `"requester"`) counts as shipped: it is in `shipped`, goes to `onShipped`, and its ledger entry gets `workaroundObsolete`. The ledger records the original's status as `originalStatus`. `workaroundObsolete(status)` is exported for hosts that check this themselves. `checkInbox()` counts such a duplicate as shipped too.
- One request `checkTickets()` cannot read (gone, or its ticket refused) no longer stops the others. It is listed under the new `failed`, and the shipments read in the same pass are reported.
- `checkInbox()` reports what the pages it read changed even when a later page fails, then throws. A request on two pages (the pages shifted) is reported once, with the later status, and paging stops after 100 pages or when the server repeats a cursor. It passes a shipped request to `onShipped` only when it is this ledger's own, also when another session already confirmed it, since that is the best reason to retire the workaround. Details the inbox gives only once a request ships (target, acceptance tests) fill in what the ledger lacks. Requests filed in another session are reported in `updated` and left to that session, as before.
- Request ids from the server are looked up as the ledger's own entries only, so an id such as `__proto__` or `constructor` can no longer write onto `Object.prototype` in the host.
- A submission the server answers as `replayed` (an `idempotencyKey` used before) that the ledger already recorded is not counted against the daily cap again. If it has shipped since, `onShipped` is called, the ticket the server returned replaces the stored one, and the submission tool tells the model it was already filed. The client reads where the request stands now and returns that status, `duplicateOf` and `demand`; the ledger keeps what it recorded when the request was filed. A replay the ledger never recorded (the first answer was lost) is recorded and counted, with the digest of the target as named before redaction. A first answer that arrives after its replay was recorded is not counted again and does not put back an earlier status. An error thrown by `onShipped` during a submission is swallowed, since the server has filed the request; the entry it receives is the ledger's after this call, with tests, ticket and workaround.
- `checkTickets()` still rejects when no request could be read at all (a dropped connection, say), so a host that retries on failure keeps doing so. A request the server says does not exist for its ticket (`not_found`) is marked `unreadable` and not read again until a read or a replay recovers a working ticket. A ledger entry's `confirmed` now follows the latest verdict the server reports, whichever session sent it.
- Server answers are checked before they are kept: a `list()` status without a string `requestId` or with an unknown `status` is dropped; `get()` rejects an answer that is not a status of the request asked for; `submit()` rejects an answer without a request id and records a status it does not know as `received`; acceptance tests are kept and run only with a supported method (`tools/call`, `resources/read`, `prompts/get`) and a well-formed `expect`. Tests already in the ledger are checked the same way before they run. `confirmShipped()` marks a request `not_evaluated` only when that one request was refused (a request-specific reason such as `not_found`, or an answer the client cannot use); a dropped connection, an expired session (`unauthenticated`), withdrawn consent or a server fault rejects the run, and so does a failed tool list (even one that is rate limited). A request on two pages is judged by its later copy. A replay never adds its draft's tests to the filed request. `runAcceptanceTest()` fails a test with a method it does not support instead of treating it as `prompts/get`, and throws (instead of reporting an error result) when a call got no answer (a dropped connection, including the SDK's "Connection closed", a timeout, a client fault); a tool's own error answer, `-32000` included, is still an error result, so no verdict is sent for a call that did not run; a test whose expected schema cannot be compiled is `not_evaluated`. A `rate_limited` answer for one request leaves that request pending; a reason the client does not know stops the run. A `list()` answer without a `requests` array rejects. A replay whose target redaction rewrote is the same draft only when this ledger's target digest matches, so a replay of such a request into an empty ledger is recorded as the original without this draft's details.
- `pendingVerification()`, `confirmShipped()` and `verificationDigest()` include a duplicate whose original shipped, unless that fix is for the original's requester only; a duplicate's tests are read from the request itself, since a list carries them only for shipped requests. `confirmShipped()` goes on to the next request when one cannot be checked, which stays `not_evaluated`.
- A replay under a key that was used for another draft (a different title, kind, description or target, or a target where none was filed), or one whose stored request could not be read, is recorded as the original request without this draft's details, fingerprint, workaround or target digest, so the other problem can still be filed. A request is counted against the daily cap once, however many replays name it.
- Fixes to 0.7.7:
  - `onLedgerError` is typed `(error) => void` again, so a reporter such as `(e) => errors.push(e)` type-checks; a promise (or any thenable) it returns is still caught.
  - `retestAndConfirm()` and `confirmShipped()` use the ticket and tests they already have, and read the ledger at most once more for a ticket before the tests run, so a ledger that fails (while tests run, or from the start) no longer stops the confirmation; `inspect()` returns the tool result when any ledger (not only a file ledger) fails to load.
  - A changes ledger holding a notice with a null `publishedAt` loads again instead of being set aside; the value reads back as `""` (no time), so it stays a string, and a save no longer keeps such a notice twice, whatever order its fields were saved in.
  - A missing ledger reached through a symbolic link is resolved from the folder the link really is in, and a chain of more than 32 links throws `LedgerError` instead of replacing the last link. A file that cannot be set aside is left private (0600), never put back to its old mode, since by then its path may name another file; a lock whose token could not be written is removed only while it is still empty.

### Upgrading

- `onShipped` can now receive a status whose `status` is `"duplicate"`: the fix is the original's, under `status.original` (its `resolution` and `version`), and the top-level `resolution` is absent. Read it through `workaroundObsolete(status)` or check `status.original`.
- A host that reads `InboxCheck` may want to log `failed`. A host that kept polling duplicates itself can stop.

## Private, never-replaced ledger files (December 9, 2026)

**Client package 0.7.7**

- `FileLedger` and `FileChangesLedger` write their files readable only by the account that runs the client (mode 0600), and a folder they create is 0700. Before, the file took the default mode, usually 0644, so other accounts on the machine could read anonymous tickets and workarounds. An existing ledger is narrowed on its next save.
- Each save applies only what this session changed to the file as it is now, so sessions sharing a ledger no longer drop or undo each other's entries, tickets, statuses or daily counts. A save takes a lock file next to the ledger (`.<hash>.lock`; one older than 30 seconds is taken as left by a session that died, and a session whose lock was taken over writes nothing), reads the file again, merges, and renames a temporary sibling over it. Loading needs no lock, so a ledger in a folder the client can only read still loads. A symbolic link to a ledger stays a link.
- The merge compares each snapshot with what was on disk when it was loaded: a request field the session changed takes its new value, every other field keeps the file's (so a status, verdict or ticket another session recorded is kept), a daily count adds the session's own submissions, and the changes ledger's `lastVersion` moves only when the session moved it. No timestamps or versions are compared, so a client clock that differs from the server's does not matter. Nothing is removed by a save: an entry, a field or a notice missing from the saved data is kept, and notices stay newest first by publication time. `mergeLedgers` and `mergeChangesLedgers` are exported.
- A ledger file that cannot be used is no longer treated as empty and then overwritten. A missing file still reads as empty. A file that is not valid JSON, or not a ledger's shape (a malformed notice included), is renamed aside to `<file>.unreadable-<time>-<random>`, made private, and the ledger starts empty. A leading byte-order mark is accepted. Any other failure (permissions, I/O, a full disk, a path that is not a regular file, a lock held too long) throws the new `LedgerError` and leaves the file alone.
- A ledger failure never turns an answer the server already gave into a failure. `submit()` returns the filed request with `notRecorded` set, so the caller keeps the request id and any ticket, and the submission tool tells the model it was filed but not recorded; `withdraw()`, `list()`, `confirm()`, `checkInbox()`, `checkTickets()` and `inspect()` return as usual, and `ChangesFeed.check()` still returns and reports what it fetched, with `notRecorded` set. The new `onLedgerError` option is told each time (an error it throws is ignored). The model is never shown the file's path.

### Upgrading

- A host that removed entries, tickets or notices by saving a ledger without them must now edit the file itself: `save()` merges and no longer replaces. `MemoryLedger` and `MemoryChangesLedger` still replace.
- A client call that reads the ledger before acting can now throw `LedgerError` when the file exists but cannot be read; before, the client went on with an empty ledger and replaced the file. Set `onLedgerError` to hear about failures after a server call.

## Servers answer server/discover (December 9, 2026)

MCP's `server/discover` lets a client learn a server's protocol versions and capabilities with one call, before or without `initialize`. Section 1 of the SEP says a server advertises this extension there, but the MCP SDK the packages build on has no `server/discover` yet, so the reference server advertised it only at `initialize`.

**Server package 0.17.0**

- `installChangeRequests` answers `server/discover` with the SDK's supported protocol versions, every capability the server registered (this extension's settings among them), the server's name and version, its instructions, and MCP's caching hints: `ttlMs` (five minutes, or `discoverTtlMs`) and `cacheScope: "private"`. The answer is built when the call arrives, so it holds capabilities the host registered after the middleware.
- It answers before `initialize` over stdio, in memory, and in the stateless fetch handler, for a client on a protocol version the SDK speaks. A client that names a newer version in `_meta` (MCP 2026-07-28) gets MCP's unsupported-version error, which lists the versions the server does speak, and falls back to `initialize`. Over HTTP the SDK's transport turns away such a client's version header before the handler runs, with the same result.
- A server that already answers `server/discover` when `installChangeRequests` runs, with its own handler or a fallback handler, keeps it. A handler the host registers later replaces the middleware's, as any SDK handler does, so it should carry the extension's settings itself. `discover: false` turns the middleware's off.
- The `initialize` advertisement is unchanged, so clients on older protocol versions see no difference.
- `DISCOVER_METHOD`, `DISCOVER_TTL_MS`, `SERVER_INFO_META_KEY`, `PROTOCOL_VERSION_META_KEY` and `UNSUPPORTED_PROTOCOL_VERSION` are exported from `@agent-change-requests/server/middleware`.

**Client package 0.7.6**

- `ChangeRequestsClient.discover()` and `ChangesFeed.discover()` read the server's settings from `server/discover` when `initialize` did not name the extension, and keep them for that client's connection, so `settings()`, `enabled()` and `available()` see them until the client connects again. `discover()` asks again once the answer is stale by its `ttlMs` (at once when it gives none). A server that answers with any JSON-RPC error, or an HTTP 404 or 405, counts as not advertising the extension there for the rest of the connection; a timeout (10 seconds by default) is passed on. An answer that is not complete is ignored.
- `discoverSettings()` and `knownSettings()` do the same for any MCP client.
- A server's settings count only when `kinds` is a nonempty list of strings (SEP section 1), at `initialize` too. An empty list used to give the model a submission tool with no kinds.

**SEP**

- Reference Implementation: the server middleware answers `server/discover`. No normative text changed, so the revision stays `2026.12.08.1`.

## Relayed requests can be subtracted exactly (December 8, 2026)

Reviews of the change below found that `relayed` alone could not do its job. A reader had no count of relayed requests that shipped, and relayed requests are not all in `byTarget.extension`, so the overlap with the maintainers' endpoint could not be removed. A relay using the GitHub issue sink also still wrote its server name into the issue.

**SEP** (revision `2026.12.08.1`)

- Section 13: the scorecard should carry `relayedShipped`, and `relayed` and `relayedShipped` inside each `byTarget` entry. A reader subtracts them to count a relayed request once, and says so when it cannot. A request only copied to an issue tracker is not relayed: nothing else counts it.
- Section 3: `relayedBy` is one line. A receiving server trims it, and drops one that is too long or holds a control character while still taking the request. A relaying server must not send it where the copy may become public. A relayed copy's `idempotencyKey` should be unique per request across servers and should not be something the requester can work out.
- Section 3: where callers cannot be told apart, a repeated `idempotencyKey` gets the original result only when the request matches the first one too.
- The draft date and the package versions in Reference Implementation are current again.

**Server package 0.16.0**

- `serverScorecard()` returns `relayedShipped`, and `relayed` and `relayedShipped` on each `byTarget` entry.
- `submit` trims `relayedBy` and drops it when it is blank, longer than 100 characters, or holds a control character, a line break or half of a character pair. The request is still accepted, so a relay on an older version that sends an odd label is not refused. Only a `relayedBy` that is not a string is an error.
- `UpstreamRelay` trims `serverName`, treats a blank one as unset, and cuts a long one on a whole character. `GitHubIssueSink` no longer writes "Relayed by" into the issue.
- A sink says whether its destination keeps a scorecard (`scored`, true for `ChangeRequestsEndpointSink`). Only those forwards count as relayed, so a maintainers' endpoint that mirrors its requests to an issue tracker no longer reports them as relayed. Links stored before this release are recognized by the shape of their ref, a request id and a ticket, whatever the ticket looks like.
- The relay's idempotency key is a random value kept with the request (`relayKey` on the stored record, read with `service.relayKeyFor()`, never returned to callers). Two relays whose local ids match no longer share a key, and a requester cannot work the key out and collect the relay's ticket from the endpoint. A sink receives it as `request.key`. The exported `relayKey()` digest remains as the fallback for a sink used without the relay.
- `serverName` is given only to a sink that is a maintainers' endpoint (`scored`). A sink of your own that may publish what it gets no longer receives it. A name with a line break or control character is cleaned up before it is sent, also when the sink is built directly.
- `submit` no longer changes the object it is given.
- An anonymous retry gets the first result, with its ticket, only when every field of the request but `relayedBy` matches the first one, `about` included, also when two submits with one key race. A different request under a used key is refused with `invalid_params`. Before this, any anonymous caller who sent a key someone else had used received that caller's ticket.
- A request that names some other extension is no longer relayed to the change requests maintainers because it says `about: "spec"`. Only a request with no extension target, or one that names the change requests extension under any vendor prefix or by a plain name such as `change-requests`, falls back to `extensionId`.
- A forward's `scored` flag is stored only when the sink sets it, so a sink of your own that says nothing is still recognized by the shape of its ref. `TargetCount` is exported.
- `SPEC_VERSION` is `2026.12.08.1`.

**Client package 0.7.5**

- Types for the new counts.
- `retestAndConfirm` checks consent again after the replay policy answers, so a call is not made when consent was withdrawn while the policy was deciding.
- Redaction finds `file:` URIs written with one slash, stops at a quote, and leaves a longer scheme that ends in `file` alone. A resource target whose name is a `file:` URI is replaced whole, so a path with spaces no longer leaves its last words behind.
- When a reviewer changes the target of a submission, the duplicate check remembers the target that was filed.
- Redaction covers everything inside `target`: a resource's name (a URI that may hold a local path), `component`, and any other key. Tool, prompt and extension names are still checked only against other servers' names. A new default rule replaces `file://` URIs. The ledger keeps a digest of the target as named (`targetKey`), so a second request about a target whose name was redacted is still pointed out.

**Upgrading from 0.15 or earlier**

- The relay's idempotency key changed in 0.15.0 and again here, where it became a random value stored with the request. A forward that reached the maintainers on an older version but failed before the relay recorded it, and is retried after the upgrade, files a second copy upstream. That needs a lost answer to straddle the upgrade. Run `forwardPending()` before upgrading, or mark the second copy duplicate.

## Requests by target, and a relay label the operator chooses (December 8, 2026)

A request to the maintainers asked for a way to tell requests about an extension from requests about each server, and to add scorecards up across servers. Each server's count mixed the two, a relayed request sat on two scorecards with nothing saying so, and the relay sent its server's name inside the idempotency key although the SEP says an endpoint cannot tell relays apart.

**SEP** (revision `2026.12.08`)

- Section 13: the scorecard should carry `byTarget`, requests and shipped requests by target type, and `relayed`, the number passed on to an extension's maintainers. A maintainers' endpoint's scorecard covers everything it received, relayed or direct. A reader adding scorecards together counts a relayed request once. The result never names a relaying server.
- Section 3: a relaying server may send `relayedBy`, a name its operator chose, and must not name itself anywhere else in the copy. The default is none. An endpoint must not require it, return it to callers, put it in the scorecard, or treat it as an identity.
- Security Implications and Open Questions updated to match. Whether a relay should be able to prove which server it is stays open.

**Server package 0.15.0**

- `serverScorecard()` returns `byTarget` and `relayed`, and the scorecard tool's text shows both.
- `ChangeRequestsEndpointSink` no longer puts `serverName` in the idempotency key. It sends it as `relayedBy`, and only when `serverName` is set.
- `submit` accepts `relayedBy` (at most 100 characters) and keeps it on the stored record. No caller reads it back. The `change_requests_submit` tool does not take it.
- `SPEC_VERSION` is `2026.12.08`.

**Client package 0.7.4**

- Types for `byTarget` and `relayed` on the scorecard. No change in behavior.

## Duplicates follow the original (December 5, 2026)

The maintainers were asked to mark requests duplicate and found the status hard to use. The spec listed `duplicate`, but only a `received` request could become one, and a requester whose request was merged never learned what became of it: the original belongs to someone else, so it cannot be read. A relaying server was worse off, because the package reported a duplicate upstream to its requester as declined.

**SEP** (revision `2026.12.05.1`)

- Section 5: any open request may be marked `duplicate`, not only a `received` one. The request it is merged into must be open or `shipped`.
- Section 6: a duplicate's status object must carry `duplicateOf` and should carry `original`, the status, `updatedAt` and, once shipped, `resolution` and `version` of the request it was merged into, with nothing from that request's content or requester. When the original changes, its duplicates get an inbox update.
- Section 11: a duplicate whose original has shipped can be confirmed.
- Section 3: a relaying server must not report a request the maintainers marked duplicate as declined. It follows `original` and moves to `shipped` or `declined` with it.

**Server package 0.14.0**

- `transition()` accepts `duplicate` from any open status. The original takes over the duplicate's own duplicates, and every status change on it (including a withdrawal) updates `original` on each duplicate and raises an inbox update for its requester.
- `get` and `list` return `original` on a duplicate. `confirm` accepts a duplicate whose original shipped.
- `ChangeRequestsEndpointSink` follows a duplicate's `original` instead of reporting it as declined. An endpoint that sends no `original` leaves the relayed request open.
- `SPEC_VERSION` is `2026.12.05.1`.

**Client package 0.7.3**

- Type for `original` on a status object. No change in behavior.

## Read back what you filed, and three relay fixes (December 5, 2026)

An implementation that relays to the maintainers' endpoint filed five requests in a few minutes. Two found the same package bug, two asked for additions to the spec, and one was about that server's own changes feed, which the bug had relayed here by mistake.

**SEP** (revision `2026.12.05`)

- Section 6: `changeRequests/get` should return the request as its requester filed it (`description`, `target`, `failureMode`, `impact`, `acceptanceTests`) and may add `stages`, the time of each stage reached so far. A requester can then read back what it filed, check for a near-duplicate before filing again, and check a fix against its own acceptance test. `context` need not be returned. `changeRequests/list` keeps the shorter shape.
- Section 3: a repeated `idempotencyKey` still returns the original result, now with `replayed: true`, so a caller that retried after a timeout does not take the first status for the current one.

**Server package 0.13.0**

- Fix: a request that targets `whats_new` with no `about` was marked `spec` and relayed to the extension's maintainers, though `whats_new` lists the server's own changes. Only the `change_requests_*` tools now mark a request `spec` on their own. `SPEC_TOOL_NAMES` is exported; `EXTENSION_TOOL_NAMES` still lists every tool the package registers.
- `get` (and the `change_requests_get` tool) returns the filed fields and `stages`, by principal or by ticket.
- A repeated idempotency key returns the first answer with `replayed: true`. The tool descriptions say so.
- `SPEC_VERSION` is `2026.12.05`.

**Client package 0.7.2**

- Types for `replayed` on the submit result and for the filed fields and `stages` on a status object. No change in behavior.

## One spelling for a revision (December 4, 2026)

An implementation that validates feed entries asked which spellings of a revision are valid. Section 1 ordered revisions numerically but never said how one is written, and its own example was unpadded.

**SEP** (revision `2026.12.04.4`)

- Section 1: a revision is written `YYYY.MM.DD` with a two-digit month and day, and `.N` is a whole number without leading zeros, starting at 1. Servers advertise `specVersion` in that form. Receivers still compare numerically, should treat another spelling of the same numbers as the same revision, and should not reject a feed entry for its spelling.
- The ordering example now uses canonical revisions.

**Server package 0.12.4**

- `SPEC_VERSION` is `2026.12.04.4`. No change in behavior: `compareVersions` already compares numerically.

## Three clarifications from skipped SHOULDs (December 4, 2026)

Two implementations listed the SHOULDs they had skipped and why. Three of the reasons showed wording that was unclear, not a rule that was wrong. No change in behavior.

**SEP** (revision `2026.12.04.3`)

- Section 8: status events are optional. A server that leaves `events` off, for example because its SDK has no Events support, is fully conforming, and the section's rules apply only when `events` is true.
- Section 3: a relaying server's own check of a relayed fix may be automatic, such as a release step that runs its tests on the new revision and confirms on a pass. It does not need a person.
- Section 13: a server whose whole endpoint requires sign-in answers the scorecard for every signed-in caller, including one that never filed, and is not expected to open an unauthenticated path.

**Server package 0.12.3**

- `SPEC_VERSION` is `2026.12.04.3`. No change in behavior.

## Two server package fixes (December 4, 2026)

Both were filed at the maintainers' endpoint by an implementation that had upgraded to 0.12.0. No change to the SEP.

**Server package 0.12.2**

- Fix: the relay recorded a revision check as made before `onRevisions` ran, so a notice that failed, for example because the operator's channel was down, was not sent again for a week. The check now counts only once the notice succeeds, and a failed one is retried on the next sync.
- `requesterRelationship` may return a promise, for a server whose roles live in a database. It is asked once per principal for each scorecard, and a lookup that fails counts as `unknown`.

## The scorecard needs no setup (December 4, 2026)

Revision 2026.12.04.1 told whoever builds a server to ask its operator which principals the operator controls. The first implementation to follow it put that question to its operator, who should never have had to answer it. Adopting the extension must not come with a questionnaire.

**SEP** (revision `2026.12.04.2`)

- Section 13: `unknown` for every principal is a complete, conforming answer. A server may mark a principal `operator_controlled` when something it already holds shows it, such as an owner or administrator role. It must not depend on asking the operator, and must not mark a principal `independently_controlled` only because it lacks such a role.

**Server package 0.12.1**

- `SPEC_VERSION` is `2026.12.04.2`. No change in behavior: `requesterRelationship` was already optional and defaults to `unknown`.

**Docs**

- IMPLEMENTING.md: the starter prompt no longer asks which principals the operator controls, and says that everything not on its list has a working default.

## Fixes from the first three upgrades (December 4, 2026)

Three independent implementations moved to revision 2026.12.04 within hours and filed seven requests at the maintainers' endpoint. All seven are answered here.

**SEP** (revision `2026.12.04.1`)

- Section 1: a revision is `YYYY.MM.DD`, with `.N` for a later one the same day, and revisions compare part by part as numbers.
- Section 1: the revision check may carry `sinceVersion`, paging parameters and the protocol handshake, and nothing that identifies a principal. It should run no more than weekly while the endpoint is not ahead.
- Section 13: a server should mark the principals its operator controls as `operator_controlled`, and whoever builds it should ask the operator which those are instead of leaving `unknown`.
- Backward Compatibility: a client's support for the extension also counts when it is advertised on the request that lists tools.
- Sections 3, 11 and 13: a ticket confirms its own request. A relaying server that has checked a relayed fix itself confirms it with the ticket, with no identity. The scorecard counts an anonymous request as `ineligible` until its ticket confirms it, and counts ticket confirmations under `unknown`.

**Server package 0.12.0**

- Fix: with no open relayed request, the relay read the revision feed on every sync. It now reads it once per `revisionCheckEveryHours` (default 168), follows up at once when an answer names a newer revision, and tells the operator once per revision and then about weekly. `revisionState` keeps the time of the last check somewhere that lasts, for hosts with no memory between runs. `checkRevisions({ force: true })` reads now.
- Fix: a failed notice count turned a stored `changeRequests/*` result into an error. The counts are now best effort, as on the tool path, and writing the reminder time no longer retries or fails when it loses a race.
- Fix: a stateless server listed `change_requests_submit` to clients that advertise the extension on the request. It is now left out of that `tools/list` answer.
- Fix: a hand-written wrapper around a sink turned the revision check off without a sign. New `wrapSink()` keeps it, and the relay reports once through `onError` when the sink for the extension cannot list revisions.
- `changeRequests/confirm` and `change_requests_confirm` accept `ticket` for a request filed anonymously, at most 10 confirmations per ticket. New `UpstreamRelay.confirmUpstream()` and `ChangeRequestsEndpointSink.confirm()`.
- Scorecard: an anonymous request with a ticket confirmation counts as `pass` or `fail`, under `unknown`.
- `SPEC_VERSION` is `2026.12.04.1`.

**Client package 0.7.1**

- `confirm()` passes the ledger's ticket for a request filed anonymously, so a client can confirm it once it ships.

**Docs**

- IMPLEMENTING.md: the starter prompt lists "which principals I control" among the operator's decisions.

## Servers check for new revisions (December 4, 2026)

The feed of revisions existed, but nothing told an implementer to read it: three implementations learned of revision 2026.12.03 only because a person told them.

**SEP** (revision `2026.12.04`)

- Section 1: every `changeRequests/*` result carries `specVersion` in `_meta`, and a maintainers' endpoint states the current revision once per session in its server instructions, never as a line on tool results.
- Section 1: a server SHOULD compare the maintainers' endpoint's `specVersion` with its own on the answers it already reads, read the changes feed when the endpoint is ahead or at least weekly, and SHOULD tell its operator when a newer revision appears. The call is anonymous and sends only the revision. Feed entries are untrusted data and never change the server's behavior by themselves. Security Implications gains "Revision notices".

**Docs**

- New [IMPLEMENTING.md](IMPLEMENTING.md) with a starter prompt for a coding agent. The README gains a diagram of the two layers: a request about a server, and a request about the standard.

**Server package 0.11.0**

- `UpstreamRelay.sync()` also checks each sink for newer revisions and returns them as `revisions` in the sync report. New `onRevisions` and `implemented` options and a `checkRevisions()` method. `ChangeRequestsEndpointSink` gains `revisionsSince()`. A sink without `revisionsSince` is not asked.
- Every `changeRequests/*` result carries `specVersion` in `_meta`, so `_meta` is now always present on those results. `ChangeRequestsEndpointSink` remembers it, and the relay skips the feed call when the endpoint is not ahead.
- `specRevisionLine()` and an `instructions` option on `changeRequestsFetchHandler`, for a maintainers' endpoint.
- `SPEC_VERSION` is `2026.12.04`.

## Spec revisions, one-owner servers, and dismissing the reminder (December 3, 2026)

From the first independent implementation of the reminder, which filed three points as change requests about the extension.

**SEP**

- Preamble and Section 1: the draft has a revision, `2026.12.03`, and servers advertise the one they implement as `specVersion`. The maintainers publish revisions on their endpoint's changes feed. The SEP announces no package releases.
- Section 13 (breaking): confirmations from operator-controlled requesters are counted. `confirmations.byRelationship` breaks pass and fail out by `operator_controlled`, `independently_controlled`, and `unknown`. `ineligible` now means anonymous requests only. Rationale and Security Implications updated.

- Section 7: `changeRequests/list` accepts `remind: false`. It covers requests the same call just read, so the response carries no reminder. Dismissal is now a MUST for servers that send the reminder.

**Server package 0.10.0**

- Advertises `specVersion`; exports `SPEC_VERSION`.
- Breaking: the scorecard counts operator-controlled confirmations and adds `byRelationship`. New `requesterRelationship` option; `isOperatorPrincipal` still works and maps true to `operator_controlled`.

- Fix: `change_requests_list` with `remind: false` dismissed before reading the inbox, so a request that call picked up still showed the reminder on the reply. It now dismisses after the read.
- `changeRequests/list` takes `remind: false`.

**Client package 0.7.0**

- `dismissConfirmReminder()`, `specVersion()`, and `byRelationship` on `ServerScorecard`.

**Docs**

- New `spec-revisions.json`. README and scorecard.md record why the six fixes went unconfirmed, what changed, the first independent implementation, and the operator-controlled label on the first server's 9 confirmations.

## A reminder to confirm after pickup (December 3, 2026)

In the field test the SEP cites, six shipped requests were read and not confirmed until a person asked for a re-test. The server's own review found four causes: reading the inbox cleared the only notice, the requesting sessions were gone, the agents that saw the line were on other jobs, and a real test needed a write the agent had no approval for.

**SEP**

- Section 6: while a shipped request is unconfirmed, the status object returned to its requester carries its `description`, `target`, and `acceptanceTests`, so a later session can retry the call.
- Section 7: a server may add `{ "unconfirmed": <count> }` for shipped requests the principal has read but not confirmed, with one fixed line that names the inbox tool, at most about once a day. Same limits as the update notice. It ends on confirmation or after a fixed window, and the principal should be able to dismiss it.
- Section 11: hosts should schedule the check, with the user's approval and a scratch area for tests that write. Requesters should write tests against read-only calls or fixtures where they can.
- Section 7: reading or dismissing a notice leaves verification pending. A host with an authorized verification workflow routes pending requests to it, and other sessions may carry on with their task. The verifier finds pending work in the inbox, not through the reminder. Shipment notes lead with the workaround the project can retire.
- Section 11: ordinary use is the first way to check (`evidence: "observed"`). An opt-in recurring verification job, weekly as a suggested start, that the owner can change, pause or run on demand, with writes only in an allowed scratch area. Checks it cannot make stay pending, with a reason. An optional digest for a person or orchestrating agent, at a destination the owner picks, with no default. New `initiatedBy` on confirmations (`user`, `schedule`, `use`, `notice`).
- Section 13: `confirmations.unconfirmedDays` (median and oldest days waiting) and `confirmations.byInitiator`.
- Rationale: the four causes, and how each change answers them. Noticing and verifying are separate jobs, and verification has a designated owner. The 80 results carried the line, but whether the client showed it to the model isn't recorded.

**Server package 0.9.0**

- `NoticeCounts` and `noticeMeta()` gain `unconfirmed`. `applyNotices()` adds the reminder line between the update and changes lines. New `unconfirmedNoticeLine()`.
- `ChangeRequestService`: `confirmReminderDays` (default 30, 0 turns it off), `confirmReminderEveryHours` (default 24, 0 for every result), `pendingConfirmations()`, and `dismissConfirmReminder()`. A request still unread counts only as an update, never in both.
- Status objects for shipped, unconfirmed requests carry `description`, `target`, and `acceptanceTests`.
- `serverScorecard()` adds `confirmations.unconfirmedDays` and `confirmations.byInitiator`, and the scorecard tool's text shows both.
- `confirm` takes, stores and returns `initiatedBy`, and so does the `change_requests_confirm` tool.
- `change_requests_list` takes `remind: false`, to be used only when the user asks.
- Behavior change: after a requester reads a shipped request, results carry `_meta.unconfirmed` and the reminder line once a day until it confirms. Set `confirmReminderDays: 0` to keep the old behavior.

**Client package 0.6.0**

- `inspect()` returns `unconfirmed` and `confirmNotice`. `modelContent()` carries the reminder line. New `confirmNoticeLine()` and `unconfirmedNoticeLine()`.
- `confirmShipped()` checks every shipped, unconfirmed request, found in the inbox, for a verification job, and confirms with `initiatedBy: "schedule"` by default. `retestAndConfirm()` uses the tests the server returns when the ledger has none, and takes `initiatedBy`.
- `pendingVerification()` lists shipped requests without a confirmation. `verificationDigest()` returns counts, request ids and a short line for a person or orchestrating agent, or null when nothing is pending. All three take `belongsToProject`, for hosts whose projects share one principal.

## Safe replay, evidence kinds, and duplicate hints (December 3, 2026)

**SEP**

- Section 11: a confirmation can say what it rests on, with `evidence` (`replay`, `observed`, or `judgment`) and `testedVersion`. Per-test outcomes can be `not_evaluated`. Before each replayed call, a client checks consent again and applies the host's policy. Annotations such as `readOnlyHint` count only for a trusted server. Anything not run is `not_evaluated`, never `pass`.
- Section 13: `confirmations.byEvidence`. Requests are counted, not weighted by principal.
- Security Implications: new paragraph on replayed acceptance tests.

**Server package 0.8.0**

- `confirm` takes and returns `evidence` and `testedVersion`, and accepts `not_evaluated` per test. The `change_requests_confirm` tool takes both.
- `serverScorecard()` adds `confirmations.byEvidence`, and the scorecard tool's text shows it.

**Client package 0.5.0**

- `retestAndConfirm()` checks consent and a replay policy (`replayPolicy`, `trustReadOnlyHints`) before each call. It confirms with `evidence: "replay"` and the server's version, and returns `not_evaluated` without confirming when a test could not run. Breaking: `status` can be `null`, and `outcome` can be `not_evaluated`.
- `submit()` drops only exact retries. A different request about a target with an open request returns `possible_duplicate` with the matches. `submit(params, { newProblem: true })` files it anyway, and the model-facing tool takes `newProblem`.
- `ConfirmParams` gains `evidence`, `testedVersion` and `adopted`.

**Demo**

- The demo's client sets `trustReadOnlyHints`, since `list_invoices` is marked read-only.

## Honest evidence and prior art (December 3, 2026)

Follows two outside reviews of the draft.

**SEP**

- Motivation: credits Standard Support (DocSpring), which is two-way, plus Emic, Feedback.now, and Issue #1877 / Discussion #1879. It no longer says every effort flows one way, and states what this extension adds: a requester-supplied acceptance test, a recorded verdict on the shipped change, and a standard way to read how often that happens.
- Rationale: new paragraph on OSLC Change Management and the Pact Broker as precedents for keeping verification separate from shipping.
- Open Questions: the HTTP binding question points to Feedback.now and Standard Support's REST endpoints.
- Reference Implementation: the demo's release script now runs the tests. "What is still missing" adds the controlled run (fix live, false claim, notice off).

**Docs**

- README: the prior art section no longer says nothing is two-way, and adds Standard Support, Emic, Feedback.now, #1877/#1879, Pact, and OSLC. A new "What the evidence shows, and what it doesn't yet" section. Next steps add the SDK maintainers, the controlled run, and a field mapping.
- Both scorecards: notes on why confirmations are missing. On the task app, the 6 later shipped requests were picked up but never confirmed. On the maintainers' endpoint, pickup and confirmation can't be measured for anonymous requests.

**Demo**

- A fixture customer, `cus_example`, so a test written with a placeholder can run. `list_invoices` text now names the filters it answered.
- The release script runs each acceptance test against the fixed version and reports its real outcome, with `not_evaluated` for a test it can't run. Before, it reported every test as `pass`.
- The scripted agent's test uses the fixture and requires at least one row, so an empty result can't pass.

## The scorecard becomes part of the extension (December 3, 2026)

**SEP**

- New Section 13, Scorecard: every server answers `changeRequests/scorecard` with its own figures in a fixed shape, counts only: requests, distinct requesters, requests by status, shipped, median hours to live, requester confirmations (`pass`, `fail`, `unconfirmed`, and `ineligible` for anonymous requests and the operator's own), and adoption. Any caller may read it, before consent too, since it is how an agent decides whether filing is worth it.
- Abstract, Section 2, Section 11, Rationale ("Every server keeps a scorecard"), Reference Implementation, and Security Implications updated to match.
- Open Questions: the question about a standard export of aggregate figures is answered by Section 13 and removed.

**Server package 0.7.0**

- `changeRequests/scorecard` method, `ChangeRequestService.serverScorecard()`, and `computeServerScorecard()`. New `isOperatorPrincipal` option.
- The `change_requests_scorecard` tool returns the server figures as `server`, followed by the caller's own ledger. A caller with no inbox (unauthenticated, anonymous, or a shared credential) now gets the server figures instead of an error.

**Client package 0.4.0**

- `ChangeRequestsClient.scorecard()` reads the server's figures. It works without consent and does not advertise the extension.

**Demo**

- The scripted run reads the scorecard before filing and again after confirming.

## Second scorecard (December 2, 2026)

**Docs**

- New `scorecard-maintainers-endpoint.md`: a snapshot of the ledger from the extension's own maintainers' endpoint. `scorecard.md` and the README point to it, and say why each server keeps its own scorecard.

## First reports from the maintainers' endpoint (December 2, 2026)

**SEP**

- Motivation: cites "the silent detour", where an agent works around a gap, still gets the right answer, and nobody files anything.
- Open Questions: whether the fallback tools need a separate `change_requests_get`, or whether `change_requests_list` should take an id and return full records.
- Section 6: `updatedAt` is the time of the server's last write, not when the change became available. Timing reports use the availability time, kept separately.

**Docs**

- Server README: how to record a stage late, with `at` on `transition()` and on `recordStage()`.
- The draft date is now December 2, 2026.

**Server package 0.6.1**

Three fixes reported through the SEP's maintainers' endpoint by an implementer running the relay in a Supabase Edge Function.

- `UpstreamRelay` keeps its sinks in a `Map`. Before, a request whose `target.name` was `constructor`, `toString` or `__proto__` found a built-in of `Object` as if it were a sink, the forward threw, and `forwardPending()` stopped at that request on every run, so later requests were never relayed.
- Only the named fields of `target` (`type`, `name`, `component`) and `impact` (`blocked`, `frequency`, `severity`, `detectability`) are kept. The service drops any other key at submit, and the relayed copy is rebuilt field by field, so a key a caller added (for example an email inside `target`) is neither stored nor sent upstream. Records stored before this release are filtered when relayed.
- `SupabaseStore.ping()` and `PostgresStore.ping()` check every table the store uses (requests, gaps, changes feed, feed readers), so `/health` reports a deployment that is missing the feed tables or their grants as unhealthy.

## Before sharing (December 1, 2026)

**SEP**

- Preamble: the maintainers' endpoint advertises the extension as `org.agentchangerequests/change-requests` and accepts callers that use any vendor prefix. It now also lists `change_requests_submit`, `change_requests_get`, and `whats_new` as tools, so a client without the extension can file a request there.
- The draft date is now December 1, 2026.

**Docs**

- Server README: the storage row points to `PostgresStore` and `SupabaseStore` instead of asking readers to write their own Postgres store.
- README: the Sanity link matches the one in the SEP.
- Recorded run: a note explains the older vendor prefix that shows in its `_meta`.

## Maintainers' endpoint (November 26, 2026)

**SEP**

- Section 3: the place an extension's maintainers accept relayed requests is now a maintainers' endpoint, an MCP server that implements this extension with `anonymous` on. A server relays as an anonymous caller and reads the answer by ticket, so relaying needs no account or credential. The Preamble, Rationale, Security Implications, and Open Questions follow.
- Preamble: the maintainers' endpoint for this extension is live, and the row "Requests about this extension" gives its address.

**Server package 0.5.0**

- New `ChangeRequestsEndpointSink`, and `endpointCaller` in `@agent-change-requests/server/endpoint`: relay to a maintainers' endpoint over Streamable HTTP with no credential. `GitHubIssueSink` stays, for maintainers who mirror requests into their own tracker.
- New `PostgresStore` in `@agent-change-requests/server/postgres`, for the tables in `migrations/postgres.sql` (Supabase included). It takes a query function, so it works with any driver, and passes both conformance suites against a real Postgres.
- New `changeRequestsFetchHandler` in `@agent-change-requests/server/fetch`: the whole extension as one `(Request) => Promise<Response>` function for Deno, Supabase Edge Functions, Workers, Bun, or Node. It is stateless, takes a body size limit and an `allow` hook, and ships a simple `rateLimiter`.
- `UpstreamRelay.forwardPending()` retries requests that could not be relayed, for example when the sink was down or a cap was reached.

**Server package 0.6.0**

- New `SupabaseStore` in `@agent-change-requests/server/supabase`: the same tables as `PostgresStore`, reached through a Supabase client with the service role. It is for hosts that give server code a client but no database connection string. It is an optional adapter: nothing else in the package uses it, and the package does not depend on `@supabase/supabase-js`.

**Server package 0.5.1** (not released on its own, included in 0.6.0)

Two fixes found by running a maintainers' endpoint on a serverless host.

- `changeRequestsFetchHandler` answers GET and DELETE with 405. It keeps no session, so it has no event stream to offer, and the stream a GET used to open never finished. A host that waits for the whole response hung on it. MCP clients send that GET after `initialize`.
- `PostgresStore` sends records as text (`$n::text::jsonb`). With a bare `::jsonb` parameter, drivers such as postgres.js encoded the JSON a second time and stored a quoted string. Reads still worked, but SQL could not look inside the record, so the time reported with a rate-limit refusal was wrong. Rows stored the old way still read correctly.

## Requests about an extension itself (November 25, 2026)

Shipped in server 0.4.0 and client 0.3.0, with the changes feed below.

**SEP**

- Section 3: a new target type, `extension`, for requests about an extension itself, with an optional `component`. Servers must accept these, should relay them to the extension's maintainers without requester identity or task context, and should carry the answer back through the inbox. An extension says where its maintainers accept relayed requests, and servers relay only there. Rationale and Security Implications explain the relay.
- Preamble: a new row names where requests about this extension go.

**Server package 0.4.0**

- `target.type` accepts `extension`, with `target.component`. A request that targets the change requests extension under any vendor prefix is marked `about: "spec"`.
- New `UpstreamRelay` and `GitHubIssueSink`: forward requests about any extension to the tracker its maintainers name, one sink per extension identifier, and sync each issue's state back as `shipped` or `declined`.
- `ChangeRequestService` gains `setUpstream()` and `recordOf()` for the builder side.

**Client package 0.3.0**

- `Target` accepts `extension` and `component`. `component` is redacted like `name`, and the open-request check compares it.

## Changes feed and anonymous callers (November 25, 2026)

The last two protocol pieces the SEP's Reference Implementation section listed as missing.

**Server package 0.4.0**

- The changes feed (SEP section 12). `service.publishChange()` adds an entry from a release script; `changeRequests/changes` and a new `whats_new` tool return what shipped after `sinceVersion` or `since`, newest first, with `currentVersion` (the `McpServer`'s version by default). The feed needs no signed-in caller. Requester-only entries and `changeRequestIds` are shown only to their owners. `removed` entries are always breaking.
- The changes notice: `{ "changes": <count> }` in `_meta`, and the line "N changes may affect your use of this server. Call whats_new to see them.", for unread breaking and deprecated entries. Reading the feed clears it, a principal's first call sets where it starts, and `whats_new` with `notify: false` turns it off.
- The settings object now carries `changes: true`. `SqliteStore` and `MemoryStore` implement the new `ChangeFeedStore`; `migrations/postgres.sql` adds its two tables, and `runFeedStoreConformance` tests other stores.
- Anonymous callers (SEP section 3), off by default. With `anonymous: true`, a caller without a principal can submit and gets a `ticket`, a bearer credential for `changeRequests/get` (and `change_requests_get`) on that one request. No inbox, notice, withdraw, confirmation, or status events for them. They share one daily cap (`anonymousDailyCap`, default 50) and count as one principal toward demand.
- With `legacyTools: false` the notice is sent as `_meta` counts only, since there is no tool the lines could name (SEP section 7).
- New exports: `applyNotices`, `changesNoticeLine`, `noticeMeta`, `compareVersions`, `ANONYMOUS_PRINCIPAL`, `isChangeFeedStore`, `validateChange`.

**Client package 0.3.0**

- New `ChangesFeed`: reads the feed from the version the client last saw, records breaking and deprecated entries about the targets it uses in a ledger that outlives the session, calls `onChange` for each, and gives the model one `whats_new` tool. `changesCount()` reads the count from `_meta` or the text line.
- `modelContent()` and `inspect()` now also carry the changes line, after the update line, for hosts that show the model structured content: the server's own line, or one built from `_meta.changes` naming `whatsNewToolName` or the server's `whats_new`. New `changesNoticeLine()`; `inspect()` returns `changes` and `changesNotice`.
- Anonymous tickets: `submit()` keeps a returned ticket in the ledger, `get()` passes it, and the new `checkTickets()` reads open anonymous requests by ticket and reports shipped ones to `onShipped`.

**Demo**

- The release script publishes the 1.1.0 fix to the changes feed, and session 2 finds it there with its own request id.

## Client 0.2.0 (November 25, 2026)

Tagged but never published to npm: the release workflow's old token was refused. These changes first reached npm in client 0.3.0.

- The client now carries the update notice for hosts that show the model a tool's `structuredContent` in place of its text, as SEP section 7 asks. `inspect()` returns `notice` and `modelContent`, and the new `noticeLine()` and `modelContent()` work without reading the inbox. The line is the server's own when present, or one built from the `_meta` count that names an inbox tool the model can call (`inboxToolName`, or the server's `change_requests_list`). It is withheld without consent or in an ephemeral session.
- New export `updateNoticeLine(count, tool)`.

## Reference implementation (November 25, 2026)

The three parts the SEP's Reference Implementation section plans, built on `@modelcontextprotocol/sdk` 1.x.

**Server package 0.3.0**

- New `installChangeRequests(server, options)` in `@agent-change-requests/server/middleware`: adds the extension to any `McpServer` in one call. It advertises the settings object under `capabilities.extensions`, answers `changeRequests/submit`, `/get`, `/list`, `/withdraw`, and `/confirm` with the error reasons from SEP section 10, and puts the update count in each result's `_meta`.
- The update notice is added to every tool registered after the install.
- The `change_requests_*` tools stay for clients without the extension. Clients that advertise it no longer see `change_requests_submit`, so the model sees one way to submit.
- Status events: with `publishEvent`, every status change produces a `changeRequest.updated` event carrying the status object, and the server advertises `events: true`. `changeRequestUpdatedEventType` is the entry for `events/list`.
- New `SqliteStore` in `@agent-change-requests/server/sqlite`, on `node:sqlite` (Node 22.5 and later) or `better-sqlite3`. It passes the store conformance suite.
- `ChangeRequestService` gains `subscribe()` for extra listeners and `statusOf()` for reading a status object without clearing its update.
- `registerChangeRequestTools` now returns the tools it registered.

**Client package 0.1.0 (new)**

- `@agent-change-requests/client` wraps `Client` from the SDK. It advertises the extension only with consent and never from an ephemeral session, gives the model one submission tool whose description the client writes, and redacts credentials, contact details, paths, and app-supplied sensitive values before sending.
- Client-side controls: a daily cap per server, no second request for a gap that is already open, and an optional review hook.
- `inspect()` reads the inbox when a result carries an update count, records shipped requests and obsolete workarounds in a ledger that outlives the session, and strips the notice line when the client has no consent.
- `retestAndConfirm()` re-runs the client's own acceptance tests and confirms with per-test outcomes.

- New release workflow, `release-client.yml`: a `client-vX.Y.Z` tag runs the client's tests and publishes it to npm with provenance, the same way the server package is released.

**Demo**

- `packages/demo`: an invoices server whose `list_invoices` cannot filter by customer in 1.0.0 and can in 1.1.0. `npm run demo` runs the loop from the gap to a confirmed shipped change and writes a transcript. CI runs it on every pull request.
- `packages/demo/recordings/claude-code-2026-11-25`: a recorded run with a real model (Claude Code, headless), from an unprompted request against 1.0.0 to a `pass` confirmation on 1.1.0, with findings. `scripts/record-claude.sh` records a new one.

## Spec draft: reference implementation status (November 25, 2026)

- The Reference Implementation section now describes the server package that exists, and lists what is still missing before review: the protocol methods, status events, the changes feed, anonymous callers, a home in the official TypeScript SDK, client support, and the demonstration server.

## Server package 0.2.0 (November 24, 2026)

- New health check, so anyone can confirm a deployed server is up and can reach its store without signing in or copying a token. `healthResponse` answers `200` with `"store": "reachable"` or `503` with `"store": "unreachable"`, and `isHealthRequest` picks out `GET /health` so it can run before the credential check.
- The answer never includes records, counts, or error text. The reason for a failure goes to the server's own `onError` hook.
- Stores may add an optional `ping()`. Without one, the check reads a single request id that does not exist.
- The store conformance suite now checks that a store passes the health check.

## Releases (November 24, 2026)

- `@agent-change-requests/server` is set up to publish to npm from a `server-v*` tag, with tests and provenance. Apps install it with `npm install` and can get update pull requests from Dependabot.
- Tests, typecheck, and build now run on every pull request.

## Spec draft: what's new (November 24, 2026)

- New Section 12: a changes feed (`changeRequests/changes`) so the people who build on a server hear about every shipped change, not only the ones they requested. Entries carry a version, type, `breaking` flag, plain summary, and a `removeAfter` date for deprecations.
- New server settings `changelogUri` and `changes`.
- The update notice can also count breaking changes and deprecations the caller has not read.
- Clients should tell their user about breaking changes and deprecations that affect tools they call.
- Two new open questions on where the feed belongs and how to describe migrations.

## Server package 0.1.0 (November 24, 2026)

First version of `@agent-change-requests/server` in `packages/server`.

- Request validation with the field limits from SEP section 3, idempotency keys, and a per-caller daily cap.
- Lifecycle from `received` to `shipped`, with terminal statuses that never move again.
- Principal-scoped inbox, the update notice in `_meta` and as one line of text, and no inbox for shared credentials.
- Confirmation with per-test outcomes and adoption, kept apart from the server's own `shipped`.
- Scorecard with stages, hours to live, build time, human time, confirmed fix rate, adoption, contract failures, and gaps.
- An `about` tag (`app` or `spec`) so lessons about the standard itself can be gathered across servers. Requests that target the `change_requests_*` tools are tagged `spec` on their own.
- MCP adapter that registers the six `change_requests_*` tools and wraps any tool with the update notice.
- In-memory store, a store conformance suite, and a Postgres schema.
