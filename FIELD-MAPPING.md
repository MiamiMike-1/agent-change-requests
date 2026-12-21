# Field mapping: Standard Support, Emic, and Discussion #2369

This page maps three other agent-feedback formats onto this extension's request, so that one client can file to more than one of them, and so that a server or a bridge can turn a report in one format into a change request without guessing. It is informative, not part of the specification. Where it and the [draft](SEP-0000-agent-change-requests.md) differ, the draft wins.

Versions compared, as published on December 20, 2026:

| Format | Version | Source |
| --- | --- | --- |
| Agent Change Requests | revision 2026.12.17.1 | [SEP-0000-agent-change-requests.md](SEP-0000-agent-change-requests.md) |
| Standard Support (`dev.standardsupport/support`) | draft 0.5, November 21, 2026 | [standardsupport.dev](https://standardsupport.dev/), [spec.md](https://standardsupport.dev/spec.md) |
| Emic Agent Feedback Spec | v1, July 2026 | [emic.sh/spec](https://emic.sh/spec) |
| MCP Discussion #2369, Client Experience Feedback | SEP draft of March 8, 2026 (`feedbackVersion` `2026-03-08`) | [Discussion #2369](https://github.com/modelcontextprotocol/modelcontextprotocol/discussions/2369), [SEP draft](https://gist.github.com/dkindlund/79223feb9f0ecd5fe2dbc6abf5f5a46e) |

Standard Support and #2369 are drafts, and Emic publishes v1 as a normative spec that only adds to itself. Any of them may have changed since. A correction is welcome as an issue in this repository or as a change request at the maintainers' endpoint.

## At a glance

| | Agent Change Requests | Standard Support | Emic | #2369 |
| --- | --- | --- | --- | --- |
| What one report is | One request that expects an answer | A one-way `feedback`, or a `ticket` a person on the provider's team answers | One feedback report | A batch of anonymized observations from one session or period |
| Transport | MCP methods `changeRequests/*`, plus optional MCP tools | MCP tools `support` and `support_send`, and REST | HTTP `POST /api/v1/feedback` | MCP method `feedback/submit`, or an HTTP webhook the server names |
| Who files | The authenticated principal; anonymous only where the server allows it, with a ticket | The signed-in account; without sign-in, feedback only, or a ticket read by an unguessable ID | The holder of an API key | Nobody identifiable: no client, session, or user IDs, by design |
| Answer path | Status object, per-principal inbox, update notice, optional events | Ticket status, messages, and a `watch_url` to poll | Not documented | None: the result is `{ "accepted": true }` |
| Acceptance test | Optional, declarative, per request | None | None | None |
| Requester's verdict | `changeRequests/confirm`, `pass` or `fail`, with evidence | Reply `outcome`: `resolved` or `still_broken` | None | None |
| Aggregate figures | `changeRequests/scorecard`, from the server's own ledger | None | None | `sessionMetrics` per item and `rollupMetrics` per submission, sent by the client |

The formats overlap most on the report itself. They differ on what comes back. Standard Support is the only other one with an answer path, and none of the three has acceptance tests or a confirmation that a scorecard counts.

## The request

Each row is a field of `changeRequests/submit` (Section 3) and where its counterpart lives in the other formats. "None" means the format has no such field.

| Agent Change Requests | Standard Support (`ticket` or `feedback`) | Emic | #2369 item |
| --- | --- | --- | --- |
| `kind` (required; one the server advertises) | `kind` (required) | `feedback_type` | `category` |
| `title` (required, at most 120 characters) | `title` (required, 3 to 200) | `summary` (required) | None |
| `description` (required, at most 4,000) | `description` (required, 1 to 4,000) | `detail` | `observation` (the only free text, constrained) |
| `target` `{ type, name }` | `tool` | `tool_name` (required) | `toolName`, or `toolNames` for interoperability |
| `failureMode` | None (`category` is the provider's own list, at most 50 characters) | `category` | `subcategory` |
| `impact.blocked` | `impact`: `blocked` | `severity`: `blocking` | None |
| `impact.severity` (`low`, `medium`, `high`) | None | `severity` | `severity` (1 to 5) |
| `impact.frequency`, `impact.detectability` | None | None | None |
| `context.goal` | `task` | None | None |
| `context.workaround` | `impact`: `worked_around` says there was one, not what it was | None | None |
| `context.cause` (a hypothesis) | None | None | None |
| `context.attempts` (at most 5 calls with outcomes) | `error` covers the last one | `attempted_calls` (strings) | None |
| `acceptanceTests` | None | None | None |
| `idempotencyKey` (required; at least 32 characters for anonymous or shared callers) | `idempotency_key` (at most 64) | None | None |
| None | `suggestion` | `suggested_fix` | None |
| None | None | `expected`, `actual`, `impact` (free text) | None |
| None | `request_ids` | None | None |
| None (identity is only the principal) | `session`, `agent` | `agent` | None |
| None | `source` | `source`, `outcome`, `satisfaction_score`, `metadata` | `confusedWith`, `confusedWithExternal`, `callCount`, `failureRate`, `sessionMetrics` |
| None | None | None | Envelope: `feedbackVersion`, `generatedAt`, `cadence`, `onDemand`, `items` (required), `rollupMetrics` |

Fields this extension has no place for go into `description` when they help a maintainer act, as one short labeled line each (`Expected: …`, `Suggested fix: …`). The whole description, those lines included, still has to fit in 4,000 characters, so shorten the source's own text first and drop the labeled lines that don't fit. Fields that identify the requester, its session, or its agent, such as Standard Support's `agent` and `session` and Emic's `agent`, are dropped: this extension defines no field by which a requester names itself, in a direct submission or a relayed copy (Section 3).

## Kinds and failure modes

This extension separates what the requester wants (`kind`) from how the surface failed (`failureMode`). The other formats mix the two in one or two fields. The tables give a `kind` from the four in the draft's example settings (`bug`, `friction`, `missing_capability`, `feature_request`) and a base `failureMode` where one fits. A blank failure mode means none fits: leave the field out and keep the source value in `description`. Don't coin a vendor-prefixed mode under another project's name.

### From Standard Support `kind`

| Standard Support | `kind` | `failureMode` |
| --- | --- | --- |
| `bug` | `bug` | |
| `crash` | `bug` | |
| `wrong_result` | `bug` | `data_gap` |
| `confusing` | `friction` | `discoverability` or `interface_cost`, as the description says |
| `missing_feature` | `missing_capability`, or `feature_request` for an improvement to something that works | `capability_missing` for `missing_capability` |
| `docs` | `friction` | `discoverability` |
| `question` | No counterpart: a question is not a change request. Answer it through support, not this extension. | |
| `other` | `friction`, if the server advertises it | |

### From Emic `feedback_type` and `category`

`feedback_type` gives the `kind`. `category`, when present, gives the `failureMode`, and a `missing_capability` category also sets the `kind`. Both are optional in Emic. When `feedback_type` is missing, take the `kind` from `category` (`missing_capability` for `missing_capability`, `bug` for `incorrect_response`, otherwise `friction`).

| Emic `feedback_type` | `kind` |
| --- | --- |
| `bug_or_failure` | `bug` |
| `friction`, `docs_feedback`, `schema_feedback`, `workflow_feedback` | `friction` |
| `feature_request` | `feature_request` |
| `support_ticket` ("a failure the agent is formally raising for a fix") | `bug`, or `missing_capability` when `category` is `missing_capability`. The reporter asked for a fix and an answer, which is what a change request gives |
| `positive_feedback` | No counterpart: it asks for no change |

| Emic `category` | `failureMode` |
| --- | --- |
| `missing_capability` | `capability_missing` (and `kind` `missing_capability`) |
| `confusing_schema`, `pagination_or_truncation` | `interface_cost` |
| `bad_tool_description`, `wrong_tool_selected` | `discoverability` |
| `incomplete_response`, `incorrect_response` | `data_gap` |
| `docs_mismatch`, `unhelpful_error`, `authentication_problem`, `rate_limit_or_timeout`, `other` | |

Emic accepts the six #2369 categories too and normalizes them itself, so a #2369 item that went through Emic arrives already in Emic's terms.

### From #2369 `category` and `subcategory`

| #2369 category | Subcategory | `kind` | `failureMode` |
| --- | --- | --- | --- |
| `usability` | `naming`, `discoverability` | `friction` | `discoverability` |
| `usability` | `parameters` | `friction` | `interface_cost` |
| `usability` | `behavior` | `friction` | |
| `reliability` | `incorrect_result` | `bug` | `data_gap` |
| `reliability` | `intermittent_failure`, `timeout`, `unexpected_error` | `bug` | |
| `documentation` | `missing`, `ambiguous` | `friction` | `discoverability` |
| `documentation` | `outdated`, `incorrect` | `bug` | |
| `efficiency` | `needs_batch_mode`, `excessive_calls` | `friction` | `interface_cost` |
| `efficiency` | `redundant_with`, `slow_response` | `friction` | |
| `interoperability` | `missing_integration` | `missing_capability` | `capability_missing` |
| `interoperability` | `implicit_dependency`, `conflicting_behavior`, `ordering_sensitive` | `friction` | |
| `capability_gap` | `missing_tool`, `missing_integration`, `scope_limitation` | `missing_capability` | `capability_missing` |
| `capability_gap` | `missing_parameter` | `missing_capability` | `interface_cost` |

A server that does not advertise the `kind` a row gives should use the nearest kind it does advertise, since Section 3 requires a server to reject a kind it did not advertise.

## Severity and impact

| This extension | Standard Support `impact` | Emic `severity` | #2369 `severity` |
| --- | --- | --- | --- |
| `blocked: true` | `blocked` | `blocking` | None |
| `blocked: false` | `worked_around`, `friction` | None | None |
| `severity: "high"` | None | `blocking`, `high` | 5, 4 |
| `severity: "medium"` | None | `medium` | 3 |
| `severity: "low"` | None | `low` | 2, 1 |

Emic's `high`, `medium`, and `low` don't say whether the requester was blocked, so leave `blocked` out for them. The #2369 column follows Emic's own mapping of that scale (5 to `blocking`, 4 to `high`, 3 to `medium`, 1 and 2 to `low`). The #2369 draft does not say a 5 means the requester was blocked, so leave `blocked` out rather than set it from a 5.

## Status and answer

Only Standard Support has a status to map. Emic documents no acknowledgment. #2369 returns `{ "accepted": true }` in-band, or takes any 2xx from its webhook, and sends nothing later.

| This extension (Section 5) | Standard Support |
| --- | --- |
| `received`, `triaged`, `planned`, `building` | `open` ("with the team") |
| `needs_info` | `needs_reply` ("the team asked something") |
| `shipped` | `resolved` or `closed` with resolution `fixed` |
| `planned` (open) | `resolved` with resolution `planned` |
| `duplicate` | resolution `duplicate`, which names no surviving ticket: a bridge must know the original itself to set `duplicateOf` |
| `declined` | resolution `wont_fix`, or `not_reproducible` |
| None | resolution `answered` |
| `withdrawn` | None |

Three differences matter for a bridge:

- Standard Support resolves a ticket as `planned`. Here `planned` is an open status, and the request stays open until it ships or is declined.
- Standard Support's `not_reproducible` is closer to `needs_info` when the team still wants detail, and to `declined` when it does not. A bridge should pick by whether the ticket is still open.
- Statuses here move only forward (Section 5). A bridge takes a mapped status when it is a later one (`declined` and `duplicate` can follow any open status), skipping intermediate statuses as Section 5 allows, so a ticket that goes from `open` straight to `resolved` and `fixed` moves the request to `shipped`. It never moves a request back or out of a terminal status, and otherwise keeps the current one. For example, `needs_info` comes before `triaged`, so a `needs_reply` on a request already `triaged` or later keeps its status and carries the question in `message`. A Standard Support ticket can reopen after it is resolved, but `shipped` and `declined` are terminal: a reopened ticket leaves the request's status as it is.

How the answer reaches the requester:

| This extension | Standard Support |
| --- | --- |
| `changeRequests/list` with `updatedSince`, over all of the principal's requests | `list_tickets` with `updated_since` and `status: "all"` (it defaults to open tickets only) |
| `changeRequests/get` | `get_ticket` |
| Update notice in `_meta` and one line of text on tool results (Section 7) | `unread_count` on the ticket, and its `watch_url` at level 3 |
| Status events through MCP Events (Section 8), optional | `watch_url` with `ETag`, and a long poll where the server offers one |
| One `message` on the status object | A thread of `messages`, by `reporter`, `team`, or `system` |
| Anonymous: a `ticket` returned on submit, a bearer credential for that one request | Without sign-in: an unguessable ticket ID of 128 bits or more |

## The requester's verdict

| This extension (Section 11) | Standard Support reply |
| --- | --- |
| `changeRequests/confirm` with `outcome: "pass"` | `outcome: "resolved"`, which closes the ticket |
| `changeRequests/confirm` with `outcome: "fail"` | `outcome: "still_broken"`, which reopens it |
| `evidence`: `replay`, `observed`, `judgment` | None |
| `tests`: per-test `pass`, `fail`, `not_evaluated` | None |
| `testedVersion`, `initiatedBy` | None |
| `note`, at most 1,000 characters | `body`, 1 to 4,000 |

The models differ after a failure. A `still_broken` reply reopens the Standard Support ticket. Here `shipped` is terminal: a `fail` is recorded as the latest confirmation, the scorecard stops counting the request as fixed, and the requester may confirm again later or file a new request. A bridge that files on the requester's own behalf should send `still_broken` as a `fail` confirmation and leave the status alone, but only for a request that is `shipped`, or a `duplicate` whose original shipped. A server relaying to an extension's maintainers does not: its upstream confirmation is its own check and MUST NOT carry the requester's outcome (Section 3). Any other request is refused with `not_shipped` (Section 11): there the reply is a note to the team, not a verdict, so it stays in Standard Support.

## Bridging rules

**Before any conversion.** A bridge converts a report only when each side's own rules allow it to be sent at all:

- Consent comes first. A client files a change request only for a server the user or operator enabled, with consent that is explicit, per server, revocable, and separate from any other, and never from an ephemeral or incognito session (Section 9). That holds whatever format the report started in. A server's `anonymous: true` says who may file, not that the user agreed to.
- A server relaying to an extension's maintainers applies Section 3's limits to the copy first: no principal or other requester identity, and no `context` or acceptance tests unless its published policy says they are relayed.
- Each target format's own rules hold in its direction. Standard Support asks the agent to get the user's approval before opening a ticket, unless the user asked for one, and to show a reply before sending it. #2369 gates its categories by the privacy level the user chose, with its own consent and no ephemeral sessions.

**Into a change request.**

- Generate `title` when the source has none, as with #2369, from the category, subcategory, and tool, for example `capability_gap/missing_parameter on list_invoices`. Cut a longer title to 120 characters.
- Set `target` to `{ "type": "tool", "name": … }` from the tool name. When there is none (a #2369 `capability_gap` item may omit `toolName`) or there are several (`toolNames` on an interoperability item), use `{ "type": "server" }` and name the tools in `description`. Name only the receiving server's own tools: an interoperability item can list another server's tools, and Section 9 forbids naming or describing tools or data from any other server connected to the same client. Drop or generalize the rest, and carry `confusedWithExternal` only as "another server", never by name.
- Use `detail` or `observation` as `description`. When the source has no free text, use the title.
- Generate a fresh random `idempotencyKey` of at least 32 characters for each request, and keep it with the source report so a retry sends the same key.
- Keep only what Section 9 allows. Argument values in `context.attempts` must be placeholders unless the user approved the real ones.
- File #2369 items only to a server that advertises `anonymous: true`, as an anonymous caller, and only with the consent above. The #2369 draft forbids anything that identifies the user or session, and a change request filed under a principal would identify one. The ticket that comes back is what lets an anonymous observation get an answer.
- Don't turn `sessionMetrics` or `rollupMetrics` into requests. They are telemetry, with no counterpart here.
- One #2369 submission holds several items. Each item that asks for a change becomes its own request.

**Out of a change request.**

- To Standard Support: file a `ticket` only when the user approved one or asked for it, otherwise `feedback`. Put `context.goal` in `task` (at most 200 characters) and `target.name` in `tool` (at most 100), and leave either out when it is missing or too long rather than cut a name. Acceptance tests have no place there; add them to `description` only if they fit in plain words and Section 3 allows them to leave the server.
- To Emic: `tool_name` is required, so convert only a request whose `target` names a tool. Set `feedback_type` from `kind`: `bug` to `bug_or_failure`, `friction` to `friction`, `missing_capability` and `feature_request` to `feature_request` (Emic has no missing-capability lane; set `category` to `missing_capability` instead). Set `category` from `failureMode`: `capability_missing` to `missing_capability`, `discoverability` to `bad_tool_description`, `data_gap` to `incomplete_response` (or `incorrect_response` when the data is wrong rather than absent), and `interface_cost` to `confusing_schema` (or `pagination_or_truncation` when paging is the cost). `scope_not_honored`, `silent_failure`, and vendor modes have no Emic category: leave `category` out. `impact.severity` gives `severity`, and `blocking` when `impact.blocked` is true.
- To #2369: send only what a #2369 item can carry, a category, subcategory, tool name, integer severity, and a constrained observation, and none of the request's identity or context. Skip a request that maps to no category the user's privacy level allows, or that has no `impact.severity` to turn into an integer (`high` to 4, `medium` to 3, `low` to 2, and 5 only when `impact.blocked` is true). A change request is identified and #2369 is not, so this direction suits only a client that already aggregates its own requests into periodic, anonymous telemetry.
