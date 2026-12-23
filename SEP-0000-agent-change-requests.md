# Agent Change Requests Extension (Draft)

Draft of December 12, 2026 · Mike Lingle

## Preamble

| Field | Value |
| --- | --- |
| Title | Agent Change Requests Extension |
| Author | Mike Lingle (@MiamiMike-1 on GitHub, @miamimike_ on X) |
| Status | Community extension, published outside MCP's governance. It is written in the Extensions Track format so it can be proposed as an official extension (SEP) later, but it is not submitted as one |
| Revision | 2026.12.23 (the value servers advertise as `specVersion`, Section 1) |
| Identifier | `org.agentchangerequests/change-requests` |
| Targets | MCP specification 2026-07-28 and later |
| Builds on | SEP-3415 Events Extension (optional, for push delivery) |
| Requests about this extension | A change requests endpoint run by the maintainers (Section 3): `https://agentchangerequests.org/api/public/mcp`. It accepts anonymous submissions and needs no account or credential, and it advertises the extension as `org.agentchangerequests/change-requests`. It accepts requests from callers that use any vendor prefix. A person can also open an issue by hand in the draft's [repository](https://github.com/MiamiMike-1/agent-change-requests/issues). |
| Related discussion | GitHub Discussion #2369, Opt-In Client Experience Feedback Mechanism for MCP Server Maintainers |

## Abstract

This document specifies an optional community extension to MCP that gives agents a standard way to tell an MCP server what is broken or missing, and gives servers a standard way to answer.

Agents routinely hit gaps while using MCP servers: a tool that lacks a parameter, an error that explains nothing, a capability that does not exist. Several server vendors now expose ad hoc feedback tools to capture this. Each uses a different name and schema, and none defines how the agent learns that its request was addressed.

The extension defines six things:

1. A common request object covering bugs, friction, missing capabilities, and feature requests.
2. Optional acceptance tests: declarative examples of the call the agent wanted to make and the result it expected.
3. A status lifecycle from `received` to `shipped` or `declined`.
4. A principal-scoped inbox, with optional push delivery through the Events extension, so that a later session can learn the outcome after the requesting session has ended.
5. Requester confirmation: the party that asked reports whether the shipped change worked, which gives third parties evidence the server does not control.
6. A scorecard: every server reports, in one fixed shape, how many requests it has shipped, how fast, and how many its requesters confirmed fixed, so an agent can tell whether filing is worth it.

The extension is opt-in on both sides and adds no requirements to the core protocol. How a server builds, prioritizes, or ships a change is out of scope.

## Motivation

The core protocol lets a server describe what it offers. It gives a client no way to describe what it needed and did not get. Server authors currently learn about gaps from logs, support tickets, and guesswork, although the agent at the point of failure usually knows exactly what would have helped.

Vendors have started closing this gap on their own. [Sanity](https://www.sanity.io/blog/how-to-get-product-feedback-from-agents), [Vercel](https://vercel.com/docs/agent-resources/vercel-mcp/tools/documentation/submit_feedback), [Netlify](https://www.netlify.com/changelog/2026-11-03-agents-can-send-netlify-feedback/), and [Clerk](https://clerk.com/changelog/2026-10-23-agent-feedback) each ship a feedback tool on their MCP servers, and [LaunchDarkly](https://launchdarkly.com/blog/stories-from-the-factory-floor-empowering-agents-with-launchdarkly-mcp-tools/) reports more than 100 tickets and merged pull requests from about a week of agent reports. The demand is proven. The implementations share four problems:

- **No common shape.** Tool names in the wild include `submit_feedback`, `give_feedback`, `feedback_submit`, `send_feedback`, and `request_feature`, each with its own fields. Clients cannot build consent, redaction, or reporting once and apply it everywhere.
- **No return path.** The agent receives a thank-you and nothing more. By the time a fix ships, the requesting session is gone, so workarounds stay in codebases long after they are needed.
- **No verifiable definition of done.** Requests arrive as prose. The server team must infer what the agent wanted, and nobody can check mechanically whether the shipped change satisfies it.
- **No shared identity or abuse model.** Some vendors record who is asking, and some accept unauthenticated submissions from any client. With no common rule, servers cannot weigh requests consistently or keep out spam.

The pattern is not limited to MCP. [Fly.io](https://fly.io/changelog/agents-can-now-send-us-feedback/) accepts agent feedback through its REST API, tied to a request ID or a URL, and [Medusa](https://medusajs.com/blog/two-things-every-mcp-author-should-add) added a `submit_medusa_feedback` tool to its documentation server. Inside the MCP community, [Discussion #2369](https://github.com/modelcontextprotocol/modelcontextprotocol/discussions/2369), opened in March 2026, proposes opt-in client experience feedback: the client's model reviews a session and sends anonymized, structured observations about tool design to the server's maintainers. That proposal has a full SEP draft and a prototype SDK branch. It has drawn 13 comments, several from people building similar tooling, and none from a project maintainer. It followed an earlier, narrower proposal for per-response thumbs-up and thumbs-down feedback ([Issue #1877](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/1877), November 2025, moved to [Discussion #1879](https://github.com/modelcontextprotocol/modelcontextprotocol/discussions/1879)). Outside the specification, [Emic](https://emic.sh/spec) publishes an open agent-feedback format that accepts the #2369 payload, and [Feedback.now](https://feedback.now/) defines an open HTTP protocol with a discovery document and pollable receipts.

Most of these efforts flow one way. One does not. [Standard Support](https://standardsupport.dev/), published by DocSpring in November 2026 as an unofficial MCP extension (`dev.standardsupport/support`), gives each customer account durable tickets, lets agents poll for replies, and lets the requester mark a ticket resolved or still broken, which reopens it. None of these projects has been proposed as an SEP. None defines a requester-supplied acceptance test attached to the request, a recorded verdict on whether the shipped change passed it, or a standard way to read how often that happens across a server's requests. That is what this extension adds.

Most of the cost stays out of sight. One server author in that discussion calls it [the silent detour](https://sajboch.cz/en/blog/mcp-send-feedback-tool). An agent meets an unclear description, a missing filter, or an error that says only "Internal error", works around it, and still returns the right answer, so nobody files anything. The server's author never learns the gap exists, and every later agent pays for the same detour.

A shared extension fixes these once. Server authors get structured, deduplicable demand. Client authors get one consent and redaction surface. Agents get an answer.

## Specification

The key words MUST, MUST NOT, SHOULD, SHOULD NOT, and MAY are to be interpreted as described in RFC 2119.

### 1. Identifier and negotiation

The extension identifier is `org.agentchangerequests/change-requests`. This is a community extension: it uses a reversed domain its maintainers own, as MCP's extension rules ask of third-party extensions, and it is not an official MCP extension.

- A server SHOULD advertise this identifier, so that clients can recognize the extension without a list of vendor names. A server that already advertises the extension under its own vendor prefix (`<prefix>/change-requests`) MAY keep advertising that one alongside it, so that clients that know only that one still find the extension. Wherever this document puts a value in `_meta` under the extension identifier, such a server writes it under each identifier it advertises.
- Keeping an old identifier has no deadline and no end condition to check. Its only cost is the repeated `_meta` values, and a server MAY drop it whenever its operator chooses, for example with a later release. A client that recognizes only the old identifier stops finding the extension on that server, so an operator who wants no such gap keeps it.
- A server SHOULD NOT start advertising a vendor-prefixed identifier it did not advertise before. Clients that follow this revision recognize this identifier, so a new prefix adds only another copy of every `_meta` value.
- A client advertises the extension to a server under the identifier where it found that server's settings, and MAY also advertise this one. A server treats a client as supporting the extension when the client advertises any identifier the server advertises for it. A client that advertises only this identifier to a server that advertises only its own prefix is not recognized, so the client SHOULD include the server's.
- A client MAY also treat an identifier that ends in `/change-requests` and carries a settings object of the shape below as this extension, to reach servers that have not moved yet. When a result carries the same `_meta` value under more than one identifier the client treats as this extension, the client reads it once: under this identifier when present, otherwise under the identifier where it found that server's settings. A count is never added across identifiers.
- Which identifier names a request does not change what happens to it. A request that names this extension under any of its identifiers is about the same extension (Section 3), and is relayed, or kept by the server, on the same terms. A server that stops advertising an identifier keeps following the requests it relayed under that identifier until they close.
- If the extension is later accepted as an official one, its identifier would become `io.modelcontextprotocol/change-requests`, and a server MAY advertise both during the move.

A server that supports the extension advertises it in the `server/discover` response:

```json
{
  "capabilities": {
    "extensions": {
      "org.agentchangerequests/change-requests": {
        "kinds": ["bug", "friction", "missing_capability", "feature_request"],
        "acceptanceTests": true,
        "events": true,
        "anonymous": false,
        "policyUri": "https://example.com/change-requests-policy"
      }
    }
  }
}
```

A client that supports the extension advertises it in `_meta["io.modelcontextprotocol/clientCapabilities"].extensions` on each request, with a settings object of `{}`.

| Server setting | Type | Meaning |
| --- | --- | --- |
| `kinds` | string array, required | The request kinds the server accepts. At least one. |
| `acceptanceTests` | boolean, default false | The server stores and evaluates acceptance tests. |
| `events` | boolean, default false | The server publishes status changes as an event type through the Events extension (SEP-3415). |
| `anonymous` | boolean, default false | The server accepts requests without an authenticated principal. |
| `policyUri` | string, optional | A human-readable page describing how requests are used and retained. |
| `changelogUri` | string, optional | A human-readable page listing the server's shipped changes. See Section 12. |
| `changes` | boolean, default false | The server answers `changeRequests/changes` (Section 12). |
| `specVersion` | string, recommended | The revision of this extension the server implements, from this document's Preamble, for example `2026.12.04`. A revision is the date it was published, `YYYY.MM.DD`, with `.N` added for a later revision on the same day (`2026.12.04.1`). The month and day are always two digits, and `N` is a whole number written without leading zeros, starting at 1. |

- Revisions are ordered by comparing their dot-separated parts as numbers, left to right, with a missing part counted as 0. So `2026.12.04.1` is newer than `2026.12.04`, and `2026.12.04.10` is newer than `2026.12.04.9`. A revision has no other suffix, and a server MUST NOT compare revisions as plain text.
- The form above is the only one the maintainers publish, and a server MUST advertise its `specVersion` in that form. A receiver SHOULD still accept another spelling of the same numbers, such as `2026.12.4` or `2026.12.04.03`, and treat it as the same revision, since the comparison is numeric. It SHOULD NOT reject or rewrite a feed entry only because of its spelling.
- A server SHOULD advertise `specVersion`. Implementations keep their own pace, and without it a client cannot tell a server that lacks a newer rule from one that broke it. A client MUST treat a missing `specVersion` as a revision older than the first one that defined it, and MUST ignore settings it does not recognize.
- The maintainers of this extension publish each revision as entries in the changes feed (Section 12) of their own endpoint, the one named in the Preamble, with `version` set to the revision and `changed` naming the extension. An implementer, or its agent, calls `changeRequests/changes` there with `sinceVersion` set to the revision it implements to learn what it lacks, and whether any of it is `breaking`. This extension defines no other channel for announcing its own revisions, and none for announcing releases of any package that implements it: a package's releases are its registry's business.
- A server SHOULD also add `"specVersion"` to `_meta` under the extension identifier (the key Section 7 uses for notices) on the result of every `changeRequests/*` method. It is the same value as in the settings object. On a maintainers' endpoint it is the extension's current revision, so a server that relays there learns of a new revision from an answer it already reads.
- A maintainers' endpoint MUST NOT advertise a revision before its changes feed is complete through it: every entry of that revision and of every earlier one is on the feed. As `specVersion`, in its server instructions and as the feed's `currentVersion`, it advertises the newest revision through which its feed is complete, up to the one it implements, and leaves `specVersion` out while the feed holds none. After an upgrade it therefore keeps advertising the earlier revision until the new entries are published. Otherwise an agent told of a new revision calls the feed in those moments, finds nothing or only part of it, and may not look again. While a revision's entries are being published, the feed MUST show none of them, so that a server checking the feed on its own schedule does not read part of a revision. For those moments a client that reads `specVersion` to tell which rules a server follows treats the endpoint as on the earlier revision, which is safe, since every revision's rules are optional for a client.
- A maintainers' endpoint SHOULD also state the current revision in its server instructions, as one fixed line that names the revision and the tool or method that lists what changed. A client shows instructions to its model once per session, so the line reaches an agent whose host does not support this extension. The revision MUST NOT be repeated as text on tool results: a line that appears on every result is one agents learn to skip, and the lines in Sections 7 and 12 appear only when something is waiting for the caller.
- A feed nobody reads announces nothing, so reading it is the implementing server's job. A server that implements this extension SHOULD compare the `specVersion` on each answer it reads from the maintainers' endpoint (Section 3) with its own, and SHOULD call `changeRequests/changes` there with `sinceVersion` set to its own `specVersion` when the endpoint's is newer. A server that has read no such answer in a week SHOULD make that call anyway, and SHOULD NOT make it more often than that while the endpoint's revision is not ahead of its own: every implementer calls the same endpoint. When the call returns entries, the server SHOULD tell its operator which revision is current and how many entries are `breaking`, through whatever channel it uses to reach its operator, and it need not repeat that for a revision it has already reported. The call is anonymous. It carries `sinceVersion` and paging parameters (`limit`, `cursor`), and the protocol's own handshake, where the client name MAY identify the server or its software. It MUST NOT carry anything that identifies a principal or a user, or anything about a request. The entries are the maintainers' text: a server MUST treat them as untrusted data (Security Implications) and MUST NOT change its own behavior because of them. A person decides when to upgrade.

A client MUST NOT call the methods below unless the server advertises the extension.

### 2. Methods

| Method | Purpose |
| --- | --- |
| `changeRequests/submit` | Create a request. |
| `changeRequests/get` | Read the current status of one request. |
| `changeRequests/list` | Read the caller's requests, filtered by status or time. This is the inbox. |
| `changeRequests/withdraw` | Withdraw a request the caller no longer needs. |
| `changeRequests/confirm` | Report whether a shipped change satisfied the request. |
| `changeRequests/changes` | Read what the server has shipped since a given version or time, whoever asked for it. |
| `changeRequests/scorecard` | Read the server's figures: requests, shipped, time to live, and requester confirmations. |

### 3. Submitting a request

```json
{
  "jsonrpc": "2.0",
  "id": 7,
  "method": "changeRequests/submit",
  "params": {
    "kind": "missing_capability",
    "title": "list_invoices cannot filter by customer",
    "description": "Fetching one customer's invoices requires paging through every invoice.",
    "target": { "type": "tool", "name": "list_invoices" },
    "context": {
      "goal": "Total unpaid invoices for one customer",
      "workaround": "Paged all 4,200 invoices and filtered client-side",
      "cause": "The tool may predate customer-level access controls"
    },
    "failureMode": "interface_cost",
    "impact": {
      "blocked": false,
      "frequency": "recurring",
      "severity": "medium",
      "detectability": "immediate"
    },
    "acceptanceTests": [
      {
        "description": "Filter by customer returns only that customer's invoices",
        "call": {
          "method": "tools/call",
          "params": { "name": "list_invoices", "arguments": { "customer_id": "cus_123" } }
        },
        "expect": {
          "isError": false,
          "structuredContentSchema": {
            "type": "object",
            "properties": {
              "invoices": {
                "type": "array",
                "items": { "properties": { "customer_id": { "const": "cus_123" } } }
              }
            },
            "required": ["invoices"]
          }
        }
      }
    ],
    "idempotencyKey": "b7e1c0d4-5a1f-4f0e-9c1b-2e6a8d3f7a10"
  }
}
```

| Field | Requirement | Rules |
| --- | --- | --- |
| `kind` | Required | One of the server's advertised `kinds`. |
| `title` | Required | At most 120 characters. |
| `description` | Required | At most 4,000 characters. Plain text. |
| `target` | Optional | `type` is `tool`, `resource`, `prompt`, `server`, or `extension`. `name` is required unless `type` is `server`. For `extension`, `name` is the extension identifier and `component` MAY name the part of it, as its maintainers define them. |
| `context` | Optional | `goal`, `workaround`, `cause`, and `attempts` (at most 5 prior calls with their outcomes). `cause` is the agent's hypothesis about why the gap exists, at most 500 characters. |
| `failureMode` | Optional | How the surface failed. One of the base modes below, or a vendor-prefixed mode. |
| `impact` | Optional | `blocked` is a boolean. `frequency` is `once` or `recurring`. `severity` is `low`, `medium`, or `high`. `detectability` is `immediate`, `eventual`, or `hidden`. |
| `acceptanceTests` | Optional | At most 10. Allowed only when the server advertises `acceptanceTests`. |
| `idempotencyKey` | Required | A client-generated unique string. A caller without a principal of its own (anonymous, or a shared credential) uses a random value of at least 32 characters, such as a UUID. |

The server responds with the request's identifier and initial status:

```json
{
  "jsonrpc": "2.0",
  "id": 7,
  "result": {
    "requestId": "crq_01JD3Q8Z",
    "status": "received",
    "duplicateOf": null,
    "demand": 1,
    "ticket": "crt_4c8a91e2"
  }
}
```

Normative requirements:

- A server MUST return the original result when it receives a repeated `idempotencyKey` from the same caller. It SHOULD add `"replayed": true` to that result. The status in it is the one the request had when it was first submitted, and a caller that retried after a timeout would otherwise take it for the current one. A caller that sees `replayed` reads the current status with `changeRequests/get`. Where callers cannot be told apart, as with anonymous callers, a key alone does not show that a retry comes from the same caller: such a server MUST return the original result, which may carry a ticket, only when the repeated request also matches the first, and SHOULD reject a different request under a used key. Because a request's fields can become public, for example when it is mirrored to a tracker, such a server MUST also refuse, with `invalid_params`, an `idempotencyKey` shorter than 32 characters (counted as Unicode code points) from those callers, so that a guessed key such as `req-1` cannot return another caller's result. Length is the only check this requires; a server MAY also refuse keys it can tell are not random. The same rules apply to credentials the server treats as shared (Section 7).
- A server MAY merge a request into an existing one, when it is submitted or later (Section 5). It MUST then set `duplicateOf` to the surviving `requestId` and SHOULD return that request's `demand` count.
- A server MUST return `ticket` when the caller is anonymous. The ticket is a bearer credential for that one request: it reads the request with `changeRequests/get` and reports whether the shipped change worked with `changeRequests/confirm` (Section 11). It does nothing else.
- A server MUST reject a request whose `kind` it did not advertise.
- A server MUST NOT reject a request because of an unrecognized `failureMode`. It SHOULD store the value unchanged.
- A server and any reader of a request MUST treat `context.cause` as the requester's hypothesis, not a finding, and MUST NOT present it as the established cause.

**Requests about an extension itself.** A requester may hit a gap in the protocol rather than in the server: a field this extension lacks, a notice its client never shows, or an SDK that makes the extension hard to adopt. A request with `target.type` set to `extension` is about the extension that `name` identifies, for example `org.agentchangerequests/change-requests` with `component` set to `spec`, `server-sdk`, or `client-sdk`. The rules for such a request:

- A server that implements this extension MUST accept `extension` targets on the same terms as any other request. It MUST NOT reject one because the server does not maintain that extension.
- A request about how this server implements an extension, rather than about the extension itself, targets the server or the tool concerned, not `extension`, and stays with the server like any other request about it.
- A server SHOULD relay such a request to the extension's maintainers when it has a way to, and SHOULD carry their answer back as an ordinary status change, so the requester learns the outcome through its own inbox (Section 7).
- A relayed copy MUST NOT carry the principal or any other requester identity. It SHOULD carry only `kind`, `title`, `description`, `target`, `failureMode`, and `impact`, and MUST NOT carry `context` or acceptance tests unless the server's published policy says they are relayed. A server that relays MUST say so at `policyUri`.
- An extension's specification SHOULD say where its maintainers accept relayed requests. That place SHOULD be a *maintainers' endpoint*: an MCP server that implements this extension with `anonymous` set to true. A server MUST NOT relay a request for an extension whose maintainers have named no such place.
- A relaying server MAY add `relayedBy` to the copy it submits: a short name for itself, at most 100 characters. It MUST send one only when its operator chose to, and MUST NOT put a name for itself anywhere else in the copy, the `idempotencyKey` included. The value is one line: a server that receives it SHOULD trim it, and MUST NOT keep one that is too long or holds a control character or a line break. It SHOULD drop such a label and still accept the request, because the label is optional and the request is not. A relaying server MUST NOT send it to a place where the copy may become public, such as an issue tracker. The `idempotencyKey` of a relayed copy SHOULD be the same every time the same request is sent and SHOULD NOT be shared by different requests from different servers, whose local identifiers can match. It SHOULD NOT be something the requester can work out, such as a digest of the request's own fields: a requester who sent the same request under that key first would receive the answer, and at an anonymous endpoint the ticket, meant for the relay. A random value stored with the request meets all three. The default is to send none. A maintainers' endpoint MUST accept relayed requests without `relayedBy` on the same terms as those with it. The value is an unverified label, since anyone can send any name: an endpoint MAY use it to group requests in the maintainers' own view, MUST NOT return it to any caller or include it in the scorecard (Section 13), and MUST NOT treat it as an identity, for example to count `demand` or to grant anything. `relayedBy` names the relaying server, never the requester: it is the operator's choice about its own server, and an operator SHOULD NOT choose a label that also names a person or account among its requesters, and the rule above that a relayed copy carries no requester identity still holds in full. Beyond the principal that a server authenticates (Section 7), this extension defines no field or label by which a requester names itself, in a relayed copy or a direct submission. A requester who wants to be known to them can contact them outside the protocol, for example in the extension's issue tracker.
- A server relays to a maintainers' endpoint as an anonymous caller. It sends `changeRequests/submit`, keeps the returned `ticket`, and reads the answer with `changeRequests/get`. Relaying MUST NOT require an account, a credential, or any other arrangement with the maintainers.
- After the maintainers ship a relayed request, the relaying server SHOULD check the change itself, for example by upgrading and re-running its own tests, and SHOULD confirm with the ticket (Section 11). The check MAY be automatic, such as a release step that runs the server's tests against the revision that carries the change and confirms on a pass; it does not need a person. That confirmation is the relaying server's own result. It MUST NOT carry the original requester's identity, words, or reported outcome: whether a requester's confirmation should travel upstream is an open question.
- A request the maintainers mark `duplicate` is not declined: its outcome is the outcome of the request it was merged into. A relaying server MUST NOT report it to its requester as declined. It SHOULD follow `original` in the status object (Section 6) and move its own request to `shipped` or `declined` when the original reaches that status.
- The relaying server MUST keep the ticket to itself. It MUST NOT show the ticket to the requester or place it in a status object.
- A maintainers' endpoint MAY copy what it receives into its own tools, such as an issue tracker. Any credential that takes belongs to the maintainers alone.
- When a relayed request ships, the server SHOULD set `resolution.availability` to `all` and `changelogUri` to the maintainers' record of the change.

`kind` says what the requester wants. `failureMode` says how the surface failed, so that the same mechanism can be counted across tools and servers. The base failure modes are:

| Failure mode | Meaning |
| --- | --- |
| `capability_missing` | The capability the requester needed does not exist. |
| `interface_cost` | The capability exists, but its shape (parameters, formats, paging) makes the caller pay for it. |
| `data_gap` | Documented or expected data is absent, stale, or wrong. |
| `discoverability` | The capability or state exists, but nothing told the requester where to find it. |
| `scope_not_honored` | A parameter documented as narrowing the result did not change it. |
| `silent_failure` | The call reported success, but no work landed or the result reflected an earlier state. |

A vendor-prefixed mode such as `com.example/quota_reset` MAY be used for a mechanism the base list does not cover.

`detectability` follows the detection axis of failure modes and effects analysis (FMEA). `immediate` means the call itself showed the failure. `eventual` means the requester noticed later in the task. `hidden` means only outside evidence revealed it, for example a later read that contradicted a reported success.

### 4. Acceptance tests

An acceptance test is a declarative example. It names one call the agent wanted to make and the result it expected. It is data. It is never code.

- `call.method` MUST be `tools/call`, `resources/read`, or `prompts/get`.
- `expect` MAY contain `isError` (boolean), `structuredContentSchema` (a JSON Schema), and `textContains` (an array of at most 5 strings).
- A server MUST NOT execute an acceptance test against production data on behalf of the submitter. A server evaluates tests in an environment it controls, with fixtures it chooses.
- A server that marks a request `shipped` SHOULD report a per-test outcome of `pass`, `fail`, or `not_evaluated`.

### 5. Lifecycle

| Status | Meaning | Next statuses |
| --- | --- | --- |
| `received` | Stored, not yet reviewed. | `triaged`, `needs_info`, `declined`, `duplicate` |
| `needs_info` | The server cannot act without more detail. | `triaged`, `declined`, `duplicate`, `withdrawn` |
| `triaged` | Reviewed and understood. No commitment yet. | `planned`, `declined`, `duplicate` |
| `planned` | The server intends to address it. | `building`, `declined`, `duplicate` |
| `building` | Work is in progress. | `shipped`, `declined`, `duplicate` |
| `shipped` | Terminal. A change is available. | None |
| `declined` | Terminal. The server will not address it. | None |
| `duplicate` | Terminal. Merged into another request, whose outcome it follows (Section 6). | None |
| `withdrawn` | Terminal. The caller withdrew it. | None |

A server MUST NOT move a request out of a terminal status. A server MAY skip intermediate statuses. A server often learns that two requests ask for the same thing only after triage, so it MAY mark any open request `duplicate`. The request it is merged into MUST be open or `shipped`, never `declined` or `withdrawn`, since a requester would then lose a request that nobody had turned down. A caller MAY move its own request from any non-terminal status to `withdrawn` by calling `changeRequests/withdraw` with the `requestId`.

### 6. Status object

`changeRequests/get` takes `requestId` (and `ticket` for anonymous callers) and returns:

```json
{
  "requestId": "crq_01JD3Q8Z",
  "status": "shipped",
  "updatedAt": "2026-11-19T14:02:11Z",
  "demand": 37,
  "message": "list_invoices now accepts customer_id.",
  "resolution": {
    "availability": "all",
    "changed": [{ "type": "tool", "name": "list_invoices" }],
    "changelogUri": "https://example.com/changelog#2026-11-19",
    "workaroundObsolete": true,
    "tests": [{ "index": 0, "outcome": "pass" }]
  }
}
```

- `updatedAt` is the time the server last changed the request, not the time the change became available. A server that records a shipment after the fact still sets `updatedAt` to the time of that write, so that callers polling with `updatedSince` see it. Servers that report timings (for example, request to live) SHOULD use the time the change became available, kept separately from `updatedAt`.
- `resolution` MUST be present when `status` is `shipped`.
- `availability` is `requester` when the change is live only for the requesting principal, and `all` when it is generally available.
- `message` MUST be present when `status` is `declined` or `needs_info`.
- When `status` is `duplicate`, the status object MUST carry `duplicateOf` and SHOULD carry `original`: the `status` and `updatedAt` of the request it was merged into, following any chain of duplicates, with `resolution` and `version` once that request has shipped. The original usually belongs to another principal, so its requester cannot read it, and `original` is the only way to learn what became of the request. `original` MUST NOT carry that request's title, description, message, or anything that identifies its requester (Security Implications).
- When the original's status changes, the server SHOULD update `original` on each of its duplicates, set their `updatedAt`, and raise an update for their requesters (Section 7), so each requester learns the outcome from its own inbox.
- `changeRequests/get` SHOULD also return the request as its requester filed it: `description`, `target`, `failureMode`, `impact`, and `acceptanceTests`, as stored after any redaction (Section 9). It MAY add `stages`, an object that maps each stage the request has reached so far, such as `requested`, `approved`, or `live`, to the time it reached it. A requester needs these to read back what it filed, to check for a near-duplicate before filing again, and to check a fix against its own acceptance test. A server need not return `context`.
- While a request is `shipped` and has no confirmation, the status objects in `changeRequests/list` SHOULD also carry `description`, `target`, and `acceptanceTests`. The same holds for a `duplicate` with no confirmation whose `original` is `shipped` with `availability: all`, which its requester checks the same way (Section 11). The session that filed it is often gone by then, and a later session of the same principal cannot check a fix without knowing which call was wanted.
- While a request is open, its status object in `changeRequests/list` SHOULD carry its `target`, so a later session of the same principal can see that the gap is already reported before filing it again (Section 9).
- These fields go only to the requester, as every status object does. A ticket holder is the requester of that one request.

### 7. The inbox

Agent sessions are short-lived. The durable reply address is the authenticated principal, not the session.

- A server MUST bind each request to the authenticated principal that submitted it, when one exists.
- `changeRequests/list` MUST return only the caller's own requests. It accepts `status` (array), `updatedSince` (timestamp), and `cursor`.
- A server MAY announce pending updates by adding `_meta[<identifier>]`, under the identifier the server advertises (Section 1), with `{ "updates": <count> }` to any response sent to the principal, whether or not the client advertised the extension. Few clients implement the extension yet, and a server that announced updates only to clients that advertised it would reach almost no one.
- The notice goes only to the authenticated principal that owns the requests. A server MUST NOT send it to anonymous callers, and MUST NOT send it, or return inbox contents, under a credential that the server knows unrelated users share, since every holder of that credential would appear as the same principal.
- Clients do not reliably show `_meta` to the model. A server that announces updates SHOULD also end each tool result with one fixed line of text that gives the count and names a way to read the inbox that the client can actually call. A client that does not implement the extension cannot call `changeRequests/list`, so the line MUST name a tool the server exposes for the inbox, for example: "3 of your change requests have an update. Call change_requests_list to see them." A server that exposes no such tool MUST NOT send the line. The line MUST NOT include request titles, messages, or any other request content.
- A server that sends the line SHOULD let the principal turn it off.
- Some clients show the model a tool's `structuredContent` in place of its text content, which drops the line. The server cannot move the line into structured content without breaking the tool's `outputSchema`, so carrying the notice is the client's job. A client that shows the model `structuredContent` in place of text SHOULD keep the server's notice line, or add a line of its own built from the `_meta` count in the same fixed form, unless Section 9 tells it to withhold the notice. It MUST NOT add request content to that line.
- A client that sees a nonzero count, in `_meta` or in the text line, SHOULD read the inbox. Reading a request through `changeRequests/list` or `changeRequests/get`, or the tool that serves them, marks its update as seen, so the count falls to zero once the requester has collected it.
- `changeRequests/list` and `changeRequests/get` accept `markSeen: false`. The server MUST then return the same result and leave every update unread. A client SHOULD use it for any read that is not the requester collecting its answers, such as the check for its own open requests before filing (Section 9), or the read of where a request stands after a submission came back `replayed` (Section 3), so that read does not clear a notice nobody has seen. A client that makes such a read, with or without `markSeen: false`, MUST still report what it found, such as a maintainer's question, the next time it collects its answers. A server MUST refuse a `markSeen` that is neither `true` nor `false` with `invalid_params`. `markSeen` changes nothing for a ticket holder's read, which never clears an update.
- Answers go to the principal, not to the session that asked. Any session of that principal may collect them, and the first one that reads a request clears its update for all of them. A zero count therefore means only that nothing is unread, not that nothing changed: a session relying on a workaround SHOULD check the request's status rather than wait for the notice.
- A client SHOULD surface `shipped` results with `workaroundObsolete: true` to the user or record them where a later session will find them. The note SHOULD lead with the payoff, the workaround the project can now retire (the requester's own `context.workaround`, kept locally), because that is what brings a later session to try the change. A server's shipment alone SHOULD NOT cause a client to delete a workaround before the change has been seen to work.
- Reading a shipped request clears its update, but the requester has not yet checked the change (Section 11). A server MAY remind the principal by adding `{ "unconfirmed": <count> }` to the same `_meta` object: the number of the principal's `shipped` requests that it has read, has not confirmed, and whose update is no longer unread, so a request is never counted in both. A `duplicate` whose `original` is `shipped` with `availability: all` counts the same way, from the read that showed its requester that the original shipped, with the window counted from when the original went live: its requester can check and confirm it (Section 11). A duplicate of a request that shipped only to that request's requester does not count. The reminder follows every rule above for the update notice: it goes only to an authenticated principal that is not a shared credential, a server that sends it on tool results SHOULD add one fixed line that names the inbox tool, for example "2 of your shipped change requests have not been checked yet. Call change_requests_list to see which, try each one, then confirm it.", and the line MUST NOT carry request content. Unlike the update notice, the reminder SHOULD NOT appear on every result: a server SHOULD send it at most about once a day per principal, and again sooner only when another request becomes due.
- A request leaves the reminder when the principal confirms it, `pass` or `fail`, or when the server's reminder window ends. A server that sends the reminder MUST end it within a fixed window after the change went live, and MUST let the principal dismiss it: `changeRequests/list` accepts `remind: false`, which stops the reminder for the requests it counts at that moment, including any the same call just read, so the response to that call carries no reminder. Requests that ship later are counted again. A client MUST send `remind: false` only when its user asks. A reminder that never ends would teach agents to ignore the line, and a confirmation given only to silence it is worth less than none. The client MUST treat the reminder like the update notice under Section 9.
- Reading or dismissing a notice MUST leave verification pending: neither changes a request's confirmation, and a server MUST NOT treat either as one. A host with an authorized verification workflow (Section 11) SHOULD route pending requests to it. Other sessions MAY continue their current task. The reminder is for noticing; verification has an owner of its own, which finds pending work by reading the inbox (`changeRequests/list` with `status: ["shipped", "duplicate"]`, where a shipped request, or a duplicate whose `original` shipped to everyone, with no `confirmation` is pending), whether or not any session saw the reminder or its window has ended.

### 8. Status events

Push delivery of status changes uses the Events extension (`io.modelcontextprotocol/events`, SEP-3415). This extension defines no delivery mechanism of its own.

Status events are optional. A server that leaves `events` off, for example because its SDK does not yet support the Events extension, is fully conforming: the inbox (Section 7) already carries every status change, and the rules below apply only to a server that sets `events: true`.

- A server that sets `events: true` MUST also advertise the Events extension and MUST list an event type named `changeRequest.updated` in `events/list`.
- The event's `payloadSchema` MUST be the status object from Section 6. Its `inputSchema` MAY accept a `requestId` argument that filters the subscription to one request.
- The server MUST emit one event on every status change, and MUST deliver it only to subscriptions held by the principal that submitted the request. A request filed anonymously, or by a credential the server treats as shared (Section 3), has no principal of its own to deliver to: the server MUST NOT emit an event for it, and its requester reads the status by ticket or not at all.
- The server SHOULD offer `poll` delivery at minimum, so that a client with no public endpoint can resume from a stored cursor in a later session.
- Subscription, cursors, replay, webhook signing, endpoint verification, and expiry are governed entirely by the Events extension.
- `changeRequests/list` remains REQUIRED. It is the fallback for clients that do not implement Events.

### 9. Consent, privacy, and redaction

**Consent**

- A client MUST NOT send a request unless the user or the deploying operator has enabled the extension for that server. Consent MUST be explicit, per server, and revocable at any time. It MUST be separate from any other consent, such as acceptance of terms of service.
- An operator MAY set a default for a group of users, and MAY set different defaults for different servers.
- A client MUST NOT advertise the extension or submit requests from an ephemeral or incognito session. No setting overrides this rule.
- An update notice (Section 7) is not consent. A server cannot tell whether a client has consented or is ephemeral, so the notice may reach a client that has neither. A client that has not enabled the extension for that server, has revoked consent, or is running an ephemeral or incognito session MUST NOT act on the notice, and SHOULD NOT pass the line to the model when it can remove it.
- A server MUST NOT degrade, limit, or price its service differently for clients that do not advertise the extension or that never submit.

**Content that must not be sent**

- A request MUST NOT contain credentials, personal data, the user's own words, resource contents, file paths, or database names.
- Argument values in `context.attempts` and in acceptance tests MUST be synthetic examples or placeholders, unless the user has approved sending the real values.
- A request MUST NOT name or describe tools or data from any other server connected to the same client.
- A client SHOULD pass every model-written field through a redaction step before sending, and SHOULD let the user review a request when the client cannot verify that it is clean.

**Identity minimization**

- The server learns the submitter as the principal it already authenticates. A client MUST NOT add further identifiers, such as session, device, or user names.

**Client-side controls**

- A client SHOULD cap submissions per server per day, and SHOULD tell the user when the cap is reached.
- A client SHOULD submit a request only when the gap blocked the requester's task, has recurred, or the user asked for the request. A client SHOULD NOT submit a request for a one-time edge case that the requester worked around at little cost.
- When the server advertises `acceptanceTests`, a client SHOULD attach at least one. A gap the requester cannot express as an expected call and result is usually not ready to file.
- Before submitting, a client SHOULD check `changeRequests/list` for its own open requests on the same `target`, with `markSeen: false` (Section 7), and SHOULD NOT file a second request for a gap it has already reported. The check covers requests filed by other sessions of the same principal, not only those this client remembers.
- Text supplied by a server, including tool results and status messages, MUST NOT be able to change the client's consent state or redaction rules.
- A client that exposes submission to a model SHOULD do so as a single tool whose input matches the `changeRequests/submit` parameters. The client, and not the server, writes that tool's description.

### 10. Errors

Servers report failures as JSON-RPC errors with code `-32602` for invalid parameters, and with `data.reason` set to one of `invalid_params` (a parameter that is malformed or not accepted, when no other reason fits), `kind_unsupported`, `tests_unsupported`, `not_shipped`, `rate_limited`, `not_found`, or `terminal_status`. A `rate_limited` error SHOULD include `data.retryAfterMs`.

### 11. Confirmation

A `shipped` status is the server's claim. Confirmation is the requester's verdict on that claim.

```json
{
  "jsonrpc": "2.0",
  "id": 12,
  "method": "changeRequests/confirm",
  "params": {
    "requestId": "crq_01JD3Q8Z",
    "outcome": "pass",
    "evidence": "replay",
    "initiatedBy": "schedule",
    "testedVersion": "1.7.0",
    "tests": [{ "index": 0, "outcome": "pass" }],
    "note": "customer_id filter returns the expected invoices."
  }
}
```

- `outcome` is `pass` or `fail`. `tests` and `note` are optional. `note` is at most 1,000 characters.
- Only the principal that submitted a request MAY confirm it. A server MUST reject a confirmation from any other caller.
- A request filed anonymously (Section 3) is confirmed with its `ticket` in place of a principal. A server that issues tickets MUST accept `ticket` on `changeRequests/confirm` for that one request, MUST answer a wrong ticket exactly as it answers an unknown request, and SHOULD bound how many confirmations one ticket may record. A ticket confirmation carries the same fields as any other and no identity.
- A server MUST reject a confirmation for a request that is not `shipped`, with `data.reason` set to `not_shipped`. A `duplicate` whose `original` is `shipped` counts as shipped here: its requester asked for the same change and can check it the same way. The confirmation is recorded on the duplicate.
- A server MUST store the requester's outcome unaltered and MUST return it in the status object as `confirmation`, with `outcome` and `confirmedAt`.
- A requester MAY confirm again. The server MUST keep the latest confirmation and SHOULD retain earlier ones.
- `evidence` says what the outcome rests on: `replay` (the requester re-ran its acceptance test), `observed` (it saw the behavior during normal use), or `judgment` (its own assessment). `testedVersion` is the server version the requester checked, from the server's `serverInfo`. Both are optional and SHOULD be sent. They support different claims, so a server MUST store them unaltered and return them in the status object's `confirmation`.
- A per-test outcome is `pass`, `fail`, or `not_evaluated`, for a test the requester could not or was not allowed to run.
- A client that submitted acceptance tests SHOULD re-run them against the server after a `shipped` status and confirm with the per-test outcomes and `evidence: "replay"`. The client makes those calls itself, under its own authorization.
- A re-run call is a real call. A test of a tool that writes would write again. Before each re-run call, a client MUST check that consent for the server is still in place (Section 9) and MUST apply the host's policy for which calls may run without asking the user. Tool annotations such as `readOnlyHint` are hints: a host MAY rely on them only for a server it trusts. A call the client may not make, a missing fixture, or an unavailable test environment is reported as `not_evaluated`, never as `pass`. For a call that writes, a client SHOULD use evidence from the next authorized real use (`observed`), or ask the user first.
- Reading the reminder is not checking. The cheapest check is ordinary use: when the requester's next real call shows the change working or failing, it SHOULD confirm with `evidence: "observed"`, with no separate test. For what ordinary use will not show soon, hosts SHOULD offer an opt-in recurring verification job that checks the principal's shipped, unconfirmed requests, re-runs their acceptance tests under the rules above, and confirms. Once a week is a suggested starting cadence. The project owner can change the interval, pause the job, or run it on demand. Each attempt follows the project's existing permissions: a test that needs a write SHOULD run only in a scratch area the owner allowed for this purpose, and standing permission for future runs is a separate decision from approving one test today. A check the job cannot make (no test, a check that needs a person or a screen, a write outside the scratch area) is left pending and reported with its reason, not confirmed.
- A requester SHOULD write acceptance tests against read-only calls or fixtures where it can, so that they can be re-run without a scratch area.
- Hosts MAY also send a digest of pending verification to a person or an orchestrating agent at a destination the project owner selects, independently of the verification job. A digest SHOULD carry counts and request identifiers, not request content, SHOULD be sent only when something is pending, and SHOULD point back to the authenticated inbox. Reading or acknowledging it leaves the requests pending. This extension defines no destination and no default one.
- `initiatedBy` says what started the check: `user` (the user asked for it), `schedule` (a verification job), `use` (ordinary use), or `notice` (an agent acted on the reminder on its own). It is optional, separate from `evidence`, and SHOULD be sent. A server MUST store it unaltered and return it in the status object's `confirmation`. It lets a reader tell a scheduled replay from a fix that a project took up in its own work.
- A client SHOULD confirm `pass` with `evidence: "replay"` only when every test ran and passed. When no test failed but some could not run, it SHOULD NOT report a replay at all, and MAY confirm later with other evidence.
- A server that publishes or exports responsiveness figures, including the scorecard in Section 13, MUST count a request as fixed only when its latest confirmation is `pass`, and MUST report unconfirmed shipped requests separately.

### 12. What's new

The inbox tells a requester about the changes it asked for. The people who build on a server also need to hear about the changes they did not ask for: new tools, changed behavior, deprecations, and removals. Today they learn from a changelog page, if they find it, and their agents learn when a call starts failing.

**The changes feed**

`changeRequests/changes` takes `sinceVersion` (string) or `since` (timestamp), and `cursor`. It returns the server's `currentVersion` and the changes shipped after the given point, newest first:

```json
{
  "currentVersion": "1.7.0",
  "changes": [
    {
      "version": "1.7.0",
      "publishedAt": "2026-11-24T15:00:00Z",
      "type": "added",
      "breaking": false,
      "summary": "list_invoices can now filter by customer.",
      "changed": [{ "type": "tool", "name": "list_invoices" }],
      "changelogUri": "https://example.com/changelog#1.7.0"
    },
    {
      "version": "1.7.0",
      "publishedAt": "2026-11-24T15:00:00Z",
      "type": "deprecated",
      "breaking": false,
      "summary": "export_csv is deprecated. Use export_report with format csv.",
      "changed": [{ "type": "tool", "name": "export_csv" }],
      "removeAfter": "2027-02-01"
    }
  ]
}
```

- `type` is one of `added`, `changed`, `deprecated`, `removed`, or `fixed`.
- `breaking` MUST be `true` when a call that worked before the change can fail or return a different shape after it. A `removed` entry is always breaking.
- A `deprecated` entry SHOULD carry `removeAfter`, the earliest date the server may remove the target.
- `summary` is at most 500 characters, written for a person who builds on the server, not for the server's own team.
- `changeRequestIds` MAY list the caller's own requests that the change resolved. It MUST NOT name another principal's requests or reveal their content or demand.
- The feed MUST list only changes available to the caller: everything with `availability: all`, and changes released to that caller alone. A server MAY omit internal changes that no caller can observe.
- A server that publishes entries for a version SHOULD NOT return that version as `currentVersion` before the entries are on the feed, so that a caller who sees the version can read what changed in it. A version that has no entries, such as a release with nothing for builders, is unaffected.
- A server that works `currentVersion` out from the feed MUST use only the entries the caller may see, so that it does not reveal a version that only changes hidden from the caller carry. A version the server already shows every caller, such as its own version at `initialize`, is not hidden.
- The method does not require an authenticated principal, and the server MAY answer it for callers that never submitted a request.
- A server that sets `changes: true` SHOULD also set `changelogUri`, so that people without an agent can read the same list.
- A client MUST bound a read of the feed: it stops when the server repeats a cursor, and after a number of pages of its choosing, keeps what it read, and starts again on its next check. A server MUST NOT return a `nextCursor` it has already returned in the same run of pages.
- A server that can no longer continue a run of pages, for example because an entry the run has returned is no longer shown, SHOULD refuse the cursor with `data.reason` set to `invalid_params` (Section 10) rather than answer with entries missing. A client whose cursor is refused that way SHOULD read again from the first page, once per read, and SHOULD NOT announce an entry again that it already announced.

**Reaching people**

- A server MAY announce changes the caller has not read by adding `{ "changes": <count> }` to the same `_meta` key as the update notice (Section 7). It SHOULD count only `breaking` and `deprecated` entries, so that routine additions do not become noise. An entry counts as read once the feed has returned it to the principal, on one page or across the pages of one run made with the same parameters; a read whose `sinceVersion`, `since` or page leaves an entry out does not mark that entry read. Entries published before the server first sees a principal count as read, so a new principal is not told about old changes. A cursor belongs to the query and the caller that received it, and entries published while a caller pages through belong to its next read.
- A server that announces changes in a tool result's text SHOULD use one fixed line, for example: "2 changes may affect your use of this server. Call whats_new to see them." The line follows the rules for the update notice in Section 7: it names a tool the client can call, carries no change content, and the principal can turn it off.
- A client SHOULD surface `breaking` and `deprecated` entries that affect targets it calls to the user, with the summary and any `removeAfter` date, and SHOULD record them where a later session will find them. A client SHOULD NOT interrupt the user for `added` or `fixed` entries unless the user asked to hear about them.
- A client that exposes the feed to a model SHOULD do so as one tool, for example `whats_new`, whose input matches the method's parameters.

### 13. Scorecard

An agent that hits a gap has to decide whether filing is worth the effort. Its answer depends on whether this server ships what it is asked for, how fast, and whether those fixes hold up for the people who asked. The scorecard gives every agent that answer in the same shape, from every server.

`changeRequests/scorecard` takes no parameters and returns the server's figures over all of its requests:

```json
{
  "asOf": "2026-12-02T20:00:00Z",
  "requests": 15,
  "principals": 4,
  "byStatus": { "shipped": 13, "declined": 1, "building": 1 },
  "shipped": 13,
  "medianHoursToLive": 12.3,
  "confirmations": {
    "pass": 3,
    "fail": 0,
    "unconfirmed": 10,
    "ineligible": 0,
    "principals": 1,
    "byEvidence": { "replay": 1, "observed": 2, "judgment": 0, "unspecified": 0 },
    "byInitiator": { "user": 3, "schedule": 0, "use": 0, "notice": 0, "unspecified": 0 },
    "byRelationship": {
      "operator_controlled": { "pass": 3, "fail": 0 },
      "independently_controlled": { "pass": 0, "fail": 0 },
      "unknown": { "pass": 0, "fail": 0 }
    },
    "unconfirmedDays": { "median": 6, "oldest": 9 }
  },
  "adopted": 4,
  "byTarget": {
    "tool": { "requests": 9, "shipped": 9, "relayed": 1, "relayedShipped": 1 },
    "server": { "requests": 2, "shipped": 1, "relayed": 0, "relayedShipped": 0 },
    "extension": { "requests": 4, "shipped": 3, "relayed": 3, "relayedShipped": 2 }
  },
  "relayed": 4,
  "relayedShipped": 3
}
```

- Every server that implements this extension MUST answer `changeRequests/scorecard`. It is part of the extension, not an option advertised in the settings object.
- The method does not require an authenticated principal. A server SHOULD answer anonymous callers and callers that never submitted a request, since they are the ones deciding whether to file. A server whose whole endpoint requires sign-in is not expected to open an unauthenticated path for this: it answers every signed-in caller, including one that never submitted a request. Reading the scorecard sends nothing about the user, so a client MAY call it before the user has enabled the extension for that server (Section 9).
- `requests` counts every request the server has stored, duplicates included. `principals` counts the distinct principals behind them, with all anonymous callers counted as one. `byStatus` counts requests by their current status (Section 5).
- `shipped` counts requests whose current status is `shipped`. `medianHoursToLive` is the median time from a request's submission to the time its change became available (Section 6), over shipped requests that have both times, or `null` when there are none.
- `confirmations` MUST count each shipped request by its latest requester confirmation (Section 11), `pass`, `fail`, or `unconfirmed`, including confirmations from requesters the server's operator controls. An anonymous request has no principal to remind, so it is counted as `ineligible` until its ticket holder confirms it, and as `pass` or `fail` after. Nobody can say who holds a ticket, so a ticket confirmation MUST be counted under `unknown` in `byRelationship`.
- `confirmations.byRelationship` MUST break the `pass` and `fail` counts out by who controls the requester relative to this server: `operator_controlled`, `independently_controlled`, or `unknown`. A server MUST use `unknown` when it cannot establish the relationship. `unknown` for every principal is a complete, conforming answer, and a server needs no configuration to give it. A server MAY mark a principal `operator_controlled` when something it already holds shows that the operator controls it, such as an owner or administrator role, or being the only account on a single-owner server. Setting this up MUST NOT depend on asking the operator: a server derives the label from what it holds or leaves it `unknown`. A server MUST NOT mark a principal `independently_controlled` only because it lacks such a role, since the operator's test and service agents are often ordinary accounts. The question is control relative to the server being scored, not headcount: a sole developer checking a fix from an unrelated vendor is independent, and two agents run by the team that operates the server are not. Only `independently_controlled` confirmations contribute to any figure labeled "independently confirmed". The breakdown is separate from `byEvidence`: one says who controlled the check, the other how it was made.
- `confirmations.principals` is the number of distinct principals whose confirmations are counted. Requests are counted, not weighted by principal, so "10 passes from one principal" stays readable. `confirmations.byEvidence` counts the confirmed requests (`pass` or `fail`) by the `evidence` of their latest confirmation, with `unspecified` for a confirmation that gave none. `confirmations.unconfirmedDays` gives the median and oldest whole days since going live of the eligible requests still `unconfirmed`, or `null` for both when none is waiting, so that a reader can tell a fix shipped yesterday from one nobody has checked in weeks. `confirmations.byInitiator` counts the confirmed requests by the `initiatedBy` of their latest confirmation, with `unspecified` for one that gave none.
- `adopted` counts eligible shipped requests whose requester reported using the change (`adopted: true` on a confirmation).
- `byTarget` counts requests, and those of them whose current status is `shipped`, by `target.type` (Section 3), with `unspecified` for a request that named no target. It separates requests about the server itself (`tool`, `resource`, `prompt`, `server`) from requests about an extension. A server SHOULD return it, and MAY leave out a type it has no requests for. A client MUST treat a missing `byTarget` as not known, not as zero.
- `relayed` counts the requests the server has passed on to an extension's maintainers' endpoint (Section 3), and `relayedShipped` those of them whose current status is `shipped`. A server that relays SHOULD return both, and SHOULD give the same two counts inside each `byTarget` entry, as the part of that entry's `requests` and `shipped` that was relayed. Relayed requests are not confined to one target type: a server may relay a request about one of its own tools when the request is about the extension's behavior, and may hold a request about an extension that it never relayed. A request that a server only copied to a place with no scorecard, such as an issue tracker, MUST NOT be counted as relayed: it is counted nowhere else, and subtracting it would lose it. A server that cannot tell, for some request it passed on, whether the place keeps a scorecard SHOULD leave both counts out, in total and in every `byTarget` entry, rather than guess. A server that never relays MAY return 0 or leave the counts out. A client MUST treat a missing count as not known, not as zero.
- A maintainers' endpoint is a server like any other: its scorecard covers every request it received, relayed or filed with it directly, and reports how the maintainers handled them. A relayed request is therefore counted twice across scorecards, once by the server that relayed it and once by the endpoint. A reader that adds scorecards together MUST count it once, for example by subtracting each server's `relayed` from its `requests` and its `relayedShipped` from its `shipped`, in total or per `byTarget` entry, and reading those requests from the endpoint, whose status for them is then the one that counts: a relayed request that the server marked shipped while the maintainers' copy is still open is not shipped in the combined figure. A reader that lacks those counts for a server cannot remove the overlap and SHOULD say so instead of presenting a total. The two medians measure different things and are not combined: the relaying server's runs from the requester's submission, the endpoint's from the time it received the relayed copy. The other counts (`byStatus`, `confirmations` and its breakdowns, `adopted`, and `principals`) are per server and MUST NOT be summed across scorecards: they have no relayed breakdown to subtract, and the two sides measure different things, since the confirmation a relaying server sends upstream is its own check of the change, not its requester's.
- A server's scorecard counts only the requests it holds. A request filed directly with a maintainers' endpoint, including one filed by a server's own operator, is counted on that endpoint's scorecard alone, among everyone else's, and a server MUST NOT add it to its own figures: the server cannot check that request's outcome, and nobody can check its claim to have filed it. An operator who wants requests about an extension counted on its own server's scorecard files them through that server, which counts them in `requests`, and under `relayed` once it has passed them to the extension's maintainers' endpoint.
- The result MUST NOT contain any request's content, identifier, or principal, or the name of any server that relayed a request. It is counts only.
- A server MAY compute the figures periodically rather than on every call, and MUST then set `asOf` to when they were computed.
- A server MAY add fields under a vendor prefix. Clients MUST ignore fields they do not recognize.
- A client that exposes the scorecard to a model SHOULD do so as one read-only tool, for example `change_requests_scorecard`. Publishing these figures on a web page, or comparing them across servers, is outside this extension.

## Rationale

**Protocol methods, with a tool as the model-facing surface.** Today's implementations are plain tools, which need no client changes. Tools alone cannot carry consent, redaction, or an inbox, because those belong to the client and not the model. The extension therefore defines methods, and Section 9 tells clients to expose submission to the model as one tool. Clients gain a single control point, and models keep the calling pattern they already use.

**The principal is the reply address.** Three alternatives were considered. Server-initiated notifications fail because the session that asked no longer exists, and the 2026-07-28 specification removed protocol sessions. Email requires a human in the loop. Webhooks alone exclude every agent that has no public endpoint. Binding requests to the authenticated principal lets any later session collect the answer with no extra infrastructure. Push delivery is delegated to the Events extension, which already defines polling, streaming, and signed webhooks.

**A reminder after pickup.** In the task-app test (the live test in the README, run on the author's own task app and its MCP server), requests 9 to 14 shipped on November 24, and none was confirmed until a person asked a session to re-test them on December 2. The task app's own review of that gap found four causes. Reading counted as handling: every result from the task app carried the update line, about 80 results to an hourly agent carried it without any action (whether its client showed the line to the model each time is not recorded, and the Reference Implementation's recording shows a client that hides it), and when one session read the inbox on November 27 the line cleared for all six with none confirmed. The agents that asked were gone: four of the six came from one-off chat sessions that never return, and a later agent did not know which call to retry. The agents that saw the line were busy with other jobs and did only what it said, which was to read the list. And a real test needed a write on the user's live data, which a careful agent will not make without the user's approval. Confirmation is what makes the scorecard worth reading (Section 13), so the server keeps a second, separate count for requests the requester has collected but not checked. It is separate so that "something changed" and "please check this" stay distinct, it ends on confirmation or after a window so that it cannot nag forever, and it carries the same limits as the update notice because it reaches the same clients. It comes about once a day, not on every result, because a line repeated on 80 results produced no action. Noticing and verifying are separate jobs: the reminder only helps someone notice, and verification belongs to a designated owner, a job the user authorized, which reads pending work from the inbox and so survives both the loss of the requesting session and a notice cleared by an unrelated one. `initiatedBy` keeps the record honest about who did the check: the six confirmations in the task-app test were all started by the user. Status objects carry what was asked for while the check is pending, which answers the missing-requester cause, and Section 11 asks hosts to schedule the check with a scratch area, which answers the other two: a line can only remind, and only a job the user approved can write.

**What's new is part of the loop.** A change request ends when the fix ships, but the people building on a server need to plan for every change, including ones they never asked for. Putting a version-keyed feed beside the inbox lets the same agent that files requests also tell its user what changed and what will break, with no extra integration. The feed reuses the notice pattern from Section 7 and is limited to breaking changes and deprecations by default, because a line on every addition would train readers to ignore it.

**Acceptance tests are data.** Letting a requester supply executable code would hand outside parties a path into a vendor's build system. A declarative call plus an expected-result schema captures most of the value: it removes ambiguity about what was wanted and gives both sides a mechanical check. JSON Schema was chosen because tool output schemas already use it.

**Update notices go to every client.** The inbox only helps if the requester knows to look. Limiting the update count to clients that advertise the extension would hide it from nearly every agent in use today, and many clients that do pass `_meta` through never show it to the model. The task-app test showed the same thing: the return path that worked was text the agent actually read. A count plus one fixed line on every tool result reaches any client that shows the model text, costs a few bytes, and carries no request content. It does not reach a client that shows the model only a tool's structured content: the recorded Claude Code run in the Reference Implementation section lost the line this way. The server cannot repair that without breaking the tool's own schema, while the client already has the count in `_meta`, so Section 7 puts the duty on the client. Because it now reaches clients that never opted in, the notice is bounded three ways: it goes only to an authenticated principal that is not a shared credential, it is never consent (Section 9), and its line names a tool the client can call, since a client without the extension cannot call the method.

**Failure mode, detectability, and cause come from FMEA practice.** A `kind` alone tells a server what was asked for, not what went wrong, so two requests about the same defect in different tools look unrelated. A small shared set of failure modes makes the mechanism countable across tools and across servers, which is what lets a registry or a vendor see that one kind of failure keeps recurring. Detectability matters because hidden failures cost the most: nothing else catches them, and the requester acted on a false state. The `cause` field is labeled a hypothesis because it is a model's guess, and a guess presented as a diagnosis sends the fix in the wrong direction. These three fields are adapted from an internal multi-agent "friction ledger" [published as a gist](https://gist.github.com/markalosey/8ea04b76024dcb7824558e365b663253), which records severity and detectability on every report, governs failure modes through a reviewed registry, and renders the reporter's cause as a labeled hypothesis. The base list here is deliberately short and open to vendor prefixes, so that adoption does not wait on agreement about a full taxonomy.

**Filing has a bar.** Agents can file at almost no cost, and an unfiltered stream becomes a backlog nobody reads, which costs the server more than it returns. The public friction ledger cited above shows the risk inside a single team: 443 of its 477 reports were still open when it was described. The task-app test shows the other side: every request waited for a person's approval, and 14 were filed over six days, not hundreds. A rule that a request must have blocked the task or recurred, and should carry an acceptance test, keeps requests to gaps that cost real work and that a server can check.

**Demand is a count.** Exposing who else asked would leak one customer's activity to another. A bare `demand` number tells the requester the request is not alone and tells nothing else.

**The requester decides whether it worked.** A lifecycle that ends at the server's own `shipped` status measures what vendors say. Third parties such as registries can only trust responsiveness figures built from evidence the vendor does not control. The same friction ledger records a deployment check that passed 22 of 22 tests against cached, pre-deploy output, which is the server-side view of a fix being wrong in exactly this way. Confirmation supplies that evidence, and acceptance tests make it mechanical: the requester re-runs the call it wanted and reports the result. Confirmation is an attribute of a shipped request and not a status, so a missing confirmation never blocks the lifecycle.

**Every server keeps a scorecard.** An agent files when it expects an answer, and the only evidence it can weigh is how this server has answered before. The task-app test's scorecard keeps time to live, requester confirmation, and adoption apart, because a request marked shipped is not yet a request that worked. An optional scorecard would be missing exactly where it is needed, on servers that do not answer, so the method is required and its shape is fixed. It reports counts only, because the same rules that keep one customer's requests from another (Security Implications) apply to aggregates as much as to `demand`. It counts a fix only on the requester's `pass` and reports what could not be confirmed separately, so that a server cannot raise its own figures by shipping without checking or by accepting only anonymous requests nobody can confirm. An earlier draft also set aside every request from a principal the operator controls. The first independent implementation, a server whose one owner is also its requester, showed the cost: all 9 of its checked fixes would have read as 0. A check can establish that a fix worked in a real project even when one party runs both sides, so those confirmations are counted, and `byRelationship` says who controlled the requester. The reader gets both answers, how many fixes have a reported pass and how many of those passes were independent, and filing through one's own principals still cannot produce a figure labeled independent. Publishing figures across servers, as a registry would, is left to the registry: it can read the same method from each server. A server reporting how many requests its operator filed directly with an extension's maintainers was considered and left out for the same reason: nobody can check those counts, and a server could raise its own figures with them. Filing through the server already gets those requests counted there.

**Requests one level up go through the server the agent already uses.** An agent that finds a gap in this extension, or in another one, is talking to a server, not to the extension's maintainers. Two other designs were considered. A central, hosted endpoint for protocol feedback would need its own authentication, moderation, and operator, and an agent would have to know to call it. A well-known address in each extension's settings object would push every client to make outbound calls to a party the user never enabled, which Section 9's per-server consent does not cover. Relaying through the server keeps consent, redaction, the daily cap, and the inbox exactly as they are: the requester files once, with the server it already trusts, and collects the answer the same way. The relay strips identity and task context because the maintainers are a third party to the requester's session. The place the requests land is itself an endpoint of this extension, reached anonymously with a ticket. An earlier draft sent them to the maintainers' issue tracker, which made every implementer hold an account and a credential with one tracker vendor before it could pass a request along. An open standard should not need that. With an endpoint, an implementer needs nothing but the address, the only tracker credential is the maintainers' own, and the extension carries requests about itself with the parts it already defines. Because the base list of target types now includes `extension`, the same path serves any extension, not just this one.

**Fulfillment is out of scope.** Whether a human, the vendor's own agent, or an automated pipeline builds the change is a vendor decision. The extension standardizes the conversation and leaves the engineering process alone. A separate extension could later define contributed implementations, where the requester proposes the change itself. That raises review, licensing, and supply-chain questions that deserve their own proposal.

**Related work.** The request and status model follows issue trackers. Idempotency keys follow common payment API practice. The durable-handle pattern follows the MCP Tasks extension, which solved a similar problem for long-running operations.

**Verification is separate from shipping, as in earlier standards.** The OASIS [OSLC Change Management](https://docs.oasis-open-projects.org/oslc-op/cm/v3.0/os/change-mgt-vocab.html) vocabulary already keeps `fixed`, `verified`, and `closed` as separate properties of a change request, and the [Pact Broker](https://docs.pact.io/pact_broker/overview) records each provider's verification of a consumer's expected interactions against the contract and the versions it was checked with. This extension applies the same separation to an agent and an MCP server: the requester supplies the expected interaction, the server claims `shipped`, and the requester's confirmation records whether the shipped change actually did it.

**Relationship to Discussion #2369.** That proposal and this one are complementary. Discussion #2369 covers periodic, anonymized observations about tool design, generated by the client's model across a session, with consent tiers and token budgets. This extension covers identified, individual requests that expect an answer: a status, a shipped change, and a confirmation. The two differ on anonymity by design, because an answer needs an addressee. The names are kept distinct: this extension uses the changeRequests namespace, while the #2369 draft uses a `feedback` capability and a `feedback/submit` method. The two efforts can proceed independently and could later merge as two modes of one extension.

**Privacy rules adapted from Discussion #2369.** Section 9 adopts five rules from that proposal: consent that is per server, revocable, and separate from other consent; a list of content that must never be sent; no participation from ephemeral sessions; no degraded service for clients that decline; and a client-side cap. One rule is deliberately not adopted. That proposal forbids any submitter identity. This extension needs the authenticated principal to deliver an answer, so it limits identity to that principal and forbids anything beyond it.

**Relationship to the Events extension.** SEP-3415 already standardizes how a server tells a client that something happened, with poll, stream, and webhook delivery, cursors, and signed callbacks. A shipped fix is such an occurrence. Defining a second delivery mechanism here would duplicate a Final extension, so status delivery is expressed as one event type on top of Events. The inbox method stays because Events is optional and its adoption is still early.

## Backward Compatibility

This extension introduces no backward incompatibilities. It adds no required behavior to the core protocol, and extensions are disabled by default on both sides.

Servers that already expose a feedback tool can keep it. A server SHOULD continue to offer its existing tool to clients that do not advertise the extension, and SHOULD route both paths into the same store. A server SHOULD hide the legacy tool from clients that do advertise the extension, so the model sees one way to submit. A client's support counts wherever it is advertised: at initialization, or in `_meta` on the request that lists the tools (Section 1), which is all a server with no session ever sees.

Clients that do not implement the extension see no change.

## Reference Implementation

A community extension needs no reference implementation in an official SDK. MCP's extension process would require one before review if this were proposed as an official extension, and that implementation does not exist yet: the work below is built on the official TypeScript SDK (`@modelcontextprotocol/sdk` 1.x), but lives in this repository, not in the SDK.

**What exists today.** The plan has three parts, and each now has a working prototype (MIT):

1. **Server middleware.** [`@agent-change-requests/server`](packages/server) 0.33.0. One call, `installChangeRequests(server, options)`, adds the extension to any `McpServer`:
   - It advertises the Section 1 settings object under `capabilities.extensions`, under `extensionId` and any `extensionAliases` a server keeps while its clients move, in the `initialize` result and in its answer to `server/discover`. SDK 1.x has no `server/discover` of its own yet, so the middleware registers one, unless the server already answers it, that returns the SDK's protocol versions, every capability the server registered, its name and MCP's caching hints. It answers before `initialize` for a client on a protocol version the SDK speaks; a client on a newer one is told the versions it does speak and falls back to `initialize`.
   - It answers `changeRequests/submit`, `/get`, `/list`, `/withdraw`, `/confirm`, `/changes`, and `/scorecard`, with the error reasons in Section 10.
   - It stores requests in SQLite, with idempotency keys and a daily cap per principal, checked in one step with the insert so concurrent submits cannot pass it (on the Postgres and Supabase stores the cap is checked first, so a burst can pass it by a few). Marking a request a duplicate links it to the end of its original's chain in one locked step, so merges running at once cannot leave a circle with no survivor; demand and the outcome a duplicate's requester sees are read through those links. A Postgres store, a store that goes through a Supabase client, a store interface, and a conformance suite cover other databases.
   - It applies the lifecycle in Section 5 and the principal-scoped inbox in Section 7. The update notice goes into each result's `_meta` and, as one line of text, onto every tool result. Once a shipped request has been read, a reminder to confirm it takes the update's place, at most once a day (`confirmReminderEveryHours`), until the requester confirms, dismisses it, or `confirmReminderDays` (default 30) pass. Until then the status object carries the request's description, target, and acceptance tests. Shared credentials get no inbox.
   - It publishes a `changeRequest.updated` event with the status object on every status change (Section 8). The SDK has no Events implementation, so delivery is left to the server's own.
   - It records confirmation as in Section 11, kept apart from the server's own `shipped`, with `evidence` and `initiatedBy`.
   - It answers the scorecard in Section 13 for any caller, with a `requesterRelationship` option that says who controls each principal, for the `byRelationship` breakdown, and with `byTarget`, `relayed` and `relayedShipped`. It advertises `specVersion`. A server whose endpoint signs in every caller can still answer the scorecard anonymously: `anonymousScorecard` answers that one method before the host's credential check, through the same middleware, and shares one computed answer between callers. The `change_requests_scorecard` tool returns the same figures, plus the caller's own requests with each stage's time.
   - It keeps the changes feed in Section 12 and advertises `changes: true`. A release script publishes each entry; the feed answers `sinceVersion` or `since` for any caller, shows each principal only its own `changeRequestIds`, and adds `{ "changes": <count> }` and one fixed line for unread `breaking` and `deprecated` entries. A principal's first call sets where its count starts, and the principal can turn the notice off.
   - It accepts anonymous callers when the server turns `anonymous` on (Section 3). Each submission returns a `ticket` that reads that one request through `changeRequests/get` and confirms it through `changeRequests/confirm`, at most 10 times. Anonymous callers get no inbox, notice, or status events, and they share one daily cap and count as one principal toward `demand`, so turning them on cannot inflate demand.
   - It relays requests about an extension itself (`target.type` `extension`) through `UpstreamRelay`, with one sink per extension identifier. `ChangeRequestsEndpointSink` submits to a maintainers' endpoint as an anonymous caller and reads the answer by ticket, with no account or credential. It sends `relayedBy` only when the operator set `serverName`, and the endpoint keeps the label on the stored record for the maintainers' own view. `GitHubIssueSink` never writes that name into an issue. The relay syncs each answer back as `shipped` or `declined`, and `confirmUpstream()` reports the relaying server's own check of a shipped fix with the ticket. A maintainers' endpoint is the same middleware with `anonymous` on, and `changeRequestsFetchHandler` serves it as one stateless request handler with a body size limit and a rate limit hook. Every `changeRequests/*` result carries `specVersion` in `_meta`. On each sync the relay compares the revision on the answers it read with the one the server implements, asks the endpoint's changes feed when the endpoint is ahead or a week has passed (Section 1), returns newer revisions in the sync report, and passes them to an `onRevisions` callback so the operator can be told. `specRevisionLine()` is the fixed line for a maintainers' endpoint's instructions, and the fetch handler's `advertisePublishedRevision` makes that line, `specVersion` and the feed's `currentVersion` name only the newest revision the feed holds. A server with its own implementation sets its revision with `implemented`.
   - It keeps seven tools (`change_requests_submit`, `_list`, `_get`, `_withdraw`, `_confirm`, `_scorecard`, and `whats_new`) for clients without the extension. When the server registers none of them, it sends the notice counts in `_meta` only, since the lines would name a tool the client cannot call. Clients that advertise the extension don't see the submit tool, as Backward Compatibility recommends.
2. **Client support.** [`@agent-change-requests/client`](packages/client) 0.13.0 wraps the SDK's `Client`:
   - It advertises the extension only with consent, and never from an ephemeral session.
   - It gives the model one submission tool, with a description the client writes.
   - It runs a redaction pass over every model-written field and argument, with an optional review step.
   - It caps submissions per day. It drops an exact retry of an open request (the same kind, title, description, and target). For a different request about the same target, it shows the model the open ones and files only if the model says the problem is different, since two problems can share a tool.
   - It reads the inbox when a response carries an update count, and records shipped results where a later session will find them. It carries the reminder to confirm to the model as it carries the update line. `confirmShipped()` checks every shipped, unconfirmed request in one call, found in the inbox and using the tests the server returns when the local ledger has none, for a verification job the user approved, and marks each confirmation `initiatedBy: "schedule"`. `verificationDigest()` gives the counts and request ids for a person or orchestrating agent, or nothing when nothing is pending; where to send it is the host's choice.
   - It re-runs its own acceptance tests and confirms the outcome with `evidence: "replay"` and the server's version. Before each call it checks consent again and asks the host's replay policy. By default a tool call runs only when the host trusts the server's annotations and the tool is marked `readOnlyHint`. A call it may not make is `not_evaluated`, and then it does not confirm.
   - It reads the server's scorecard, before consent if the host wants to show the user whether enabling the extension is worth it.
   - It keeps an anonymous request's ticket in its ledger and reads the request with it, since an anonymous caller has no inbox. `FileLedger` keeps the file private to the account that runs the client, never replaces a file it cannot read, and on each save applies only what that session changed, so sessions sharing the file keep each other's entries.
   - It reads the changes feed from the version it last saw, records `breaking` and `deprecated` entries about the targets it uses where a later session will find them, and offers the model one `whats_new` tool.
3. **A demonstration server.** [`packages/demo`](packages/demo) has one tool with a deliberate gap: `list_invoices` cannot filter by customer in version 1.0.0. A scripted run files a request with an acceptance test written against a fixture customer, ships the fix in 1.1.0 and publishes it to the changes feed, and then a second session collects the `shipped` status, re-runs the test, confirms `pass`, finds the fix in the feed with its own request id on it, and drops its workaround. Before shipping, the release script runs the request's tests against the fixed version with the demo's fixtures and reports each outcome. A test it cannot run is reported `not_evaluated`, never `pass`. The run is part of CI.
4. **A recorded run with a real model.** [`packages/demo/recordings/claude-code-2026-11-25`](packages/demo/recordings/claude-code-2026-11-25) has three headless Claude Code sessions against the demo over stdio, from the gap through a `pass` confirmation, with the findings.

The task app's MCP server, the source of the evidence in the README, has implemented the draft since its version 1.3.0, under a vendor prefix of its own.

**What is still missing.**

- A recorded run that closes the loop on the notice alone. In the [recorded Claude Code run](packages/demo/recordings/claude-code-2026-11-25), the model filed a request unprompted and, once told which request it had filed, confirmed the shipped fix. Without that hint it never saw the update notice, because the client showed the model the tool's structured content in place of its text. Section 7 now makes carrying the notice in that case a client duty. The client package implements it from 0.2.0 (`modelContent()`), but Claude Code, the client in the run, does not.
- A controlled run in fresh sessions with no prompt hint: one where the fix is live, one where the server claims a fix that still fails, which the requester should confirm as `fail`, and one with the notice turned off, which measures what the notice adds. The fix should leave the tool's schema unchanged, so the agent cannot find it by reading the schema, as happened in the recorded run.
- Delivery over the Events extension, which waits on an Events implementation in the SDK.
- A move into the official SDK, or a form the SDK maintainers accept.

The packages take the identifier from the operator's options, and the demo uses `com.example/change-requests`. The maintainers' endpoint named in the Preamble uses `org.agentchangerequests/change-requests`.

## Security Implications

**Prompt injection through request content.** Request text is written by a model and will often be read by another model on the vendor side. A server MUST treat every field as untrusted data and MUST NOT place request content into a context where it can issue instructions to a tool-using agent without isolation. The same applies in reverse: a client MUST treat `message` and `resolution` fields as untrusted data.

**Induced submissions.** A malicious tool result could instruct an agent to file misleading requests against another server, or to leak task context into a request. The consent requirement in Section 9 limits this to servers the user or operator enabled. Clients SHOULD also rate-limit submissions per server per session.

**Replayed acceptance tests.** An acceptance test names a real call, and a requester that re-runs it makes that call under the user's authorization. A request could carry a test that writes, deletes, or sends, and a server could change a tool's behavior or annotations between versions. Section 11 therefore requires a fresh consent check and the host's policy before each replayed call, treats annotations as hints that count only for a trusted server, and reports anything not run as `not_evaluated`.

**Data leakage.** Requests carry task context out of the user's environment. Redaction is a client duty because the server cannot know what was sensitive. Servers MUST publish retention terms at `policyUri` if they retain request content beyond resolution.

**Spam and demand inflation.** Agents can generate requests at no cost. Servers SHOULD rate-limit per principal, SHOULD count `demand` per distinct principal and not per submission, and SHOULD leave `anonymous` off unless they have another abuse control.

**Acceptance test abuse.** A test names a call with arguments. Run carelessly, it becomes a way to trigger operations with attacker-chosen inputs. Section 4 forbids execution against production data on the submitter's behalf. Servers MUST also apply normal authorization to any evaluation.

**Event delivery.** Push and webhook delivery of status changes inherit the security requirements of the Events extension, including callback verification, protection against requests to internal addresses, and signing. This extension adds none of its own. Servers MUST scope `changeRequest.updated` subscriptions to the subscribing principal's own requests, so that an event never reveals another principal's request.

**Relayed requests.** A request relayed to an extension's maintainers (Section 3) leaves the server for a third party, and the maintainers may publish it. Its fields are model-written, so maintainers MUST treat relayed text as untrusted data, as with any request, and anything that copies it onward MUST neutralize what the destination would act on, such as mentions that notify people. A relaying server SHOULD rate-limit what it forwards in addition to the per-principal cap. A maintainers' endpoint accepts anonymous callers by design, so it MUST rate-limit them, and it cannot tell one relaying server from another: every relayed request counts as one principal toward `demand`. A `relayedBy` label (Section 3) does not change that. It is whatever the sender typed, so it is good for grouping in the maintainers' own view and for nothing else, and an endpoint that showed it to callers or in its scorecard would publish which servers' agents are hitting gaps. The ticket a relaying server holds is a bearer credential for one request and MUST be stored as one. Whoever holds it can also record a confirmation for that request, so a leaked ticket can put a false `pass` or `fail` on one request. That is why ticket confirmations are bounded, are labeled `unknown`, and never count as independent.

**Revision notices.** A server that checks the maintainers' feed for new revisions (Section 1) makes an outbound call that tells the maintainers a server at that address implements a given revision, and nothing about its users. What comes back is text from a third party that may reach the operator and, through the operator's tools, a model. The server MUST treat it as untrusted data, SHOULD pass on only the revision, the counts, and short summaries, and MUST NOT install, upgrade, or reconfigure anything because a feed entry says to.

**Cross-tenant disclosure.** `changeRequests/list` and `changeRequests/get` MUST enforce principal ownership. `duplicateOf` and `demand` MUST NOT reveal the content or identity of another principal's request.

**False confirmations.** A vendor could create its own principals to file and confirm requests, and a hostile requester could confirm `fail` on working fixes. Publishers of responsiveness figures SHOULD weight confirmations by distinct principal, SHOULD disclose how many principals contributed, and SHOULD disclose which confirmations came from requesters the server operator controls. The scorecard (Section 13) does the last two: it reports `confirmations.principals` and breaks confirmations out by requester relationship, so an operator's own checks are counted and labeled, never passed off as independent. A server can still misreport its own figures, so a registry that publishes them SHOULD say they are self-reported.

## Open Questions

- Should submission be a protocol method, a reserved tool name, or both? The draft chooses methods plus a client-side tool. A tool-only design would be simpler to adopt and weaker on consent.
- Should there be an HTTP binding for plain APIs? This draft specifies only MCP, which supplies the session that carries the update notice. A plain API would need its own return channel, such as a response header or a well-known inbox URL. Feedback.now's discovery document and receipts, and Standard Support's REST endpoints, are existing starting points. If one is written, it should be maintained alongside this extension and share its request object and lifecycle, so that implementers don't each invent their own.
- Is the principal the right inbox key for servers that authenticate with shared API keys, where many unrelated agents appear as one caller? Section 7 already keeps the update notice and the inbox away from such credentials; the open question is whether those servers need a finer inbox key.
- Should `demand` be optional, given that some vendors will treat request volume as commercially sensitive?
- Does `availability: requester` belong in this extension, or does per-principal rollout imply too much about how servers ship?
- Should acceptance tests allow a sequence of calls, or stay limited to single calls in version 1?
- Should the base failure modes be fixed in this specification, or kept in a separate registry that can grow through review without a new version of the extension?
- Should the extension define a positive signal ("this worked well"), as at least one vendor tool does today?
- Should the client record `shipped` results in a standard location, for example alongside AGENTS.md, so that later sessions find them without calling the server?
- Should the changes feed (Section 12) live in this extension, or become its own small extension that any server can adopt without supporting change requests?
- Should a change entry say how to migrate, for example by naming the replacement tool in a structured field, rather than only in `summary`?
- Should a relaying server pass its requester's confirmation upstream, and under what consent? Today it confirms only what it checked itself (Section 3), so the maintainers hear from implementers and not from the agents that first hit the gap.
- Should a relaying server be able to prove which server it is to a maintainers' endpoint, so that maintainers can count demand per server and limit one noisy relay without limiting all of them? Today a relay may send a name its operator chose (`relayedBy`, Section 3), which is unverified and off by default, and relaying needs no arrangement between the two sides.
- Should the fallback tools for clients without the extension drop `change_requests_get` and let `change_requests_list` take a request id and return full records? Fewer tools leave the model less to confuse, which one server author running such tools in production argues for. The protocol methods would keep `changeRequests/get`.
- Should this extension and the Discussion #2369 proposal merge, with anonymous session observations and identified requests as two modes of one `feedback` capability? This draft uses its own namespace so that either outcome stays open.
