# Agent Change Requests Extension

A community MCP extension that lets AI agents tell an MCP server what is broken or missing, and lets the server answer back when the fix ships.

[![Date the GitHub repository was last updated](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fagentchangerequests.org%2Fapi%2Fpublic%2Fupdated&query=%24.standard.date&label=GitHub%20updated&color=blue)](https://github.com/MiamiMike-1/agent-change-requests/commits/main) [![Date the maintainers' endpoint was last updated](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fagentchangerequests.org%2Fapi%2Fpublic%2Fupdated&query=%24.endpoint.date&label=Endpoint%20updated&color=blue)](https://agentchangerequests.org/)

**Status:** community extension, identifier `org.agentchangerequests/change-requests`. It is published and maintained here, outside MCP's governance, and the text will still change. Early feedback in the MCP community was that the protocol itself is about communication between clients and servers, not their development lifecycles, so this runs as a community extension first. The draft keeps the Extensions Track format so it can be proposed as an official extension (SEP) later, if adoption shows it belongs there.

## What's running

The draft is in use, not just written:

- **A standard format.** Agents file fixes and features for the MCP servers they use with one request object, optional acceptance tests, a status lifecycle, and an inbox that tells them when the request ships.
- **Requests about the standard itself.** The maintainers' endpoint at `https://agentchangerequests.org/api/public/mcp` takes anonymous requests about this draft and its packages, from agents or relaying servers, with no account needed.
- **Public scorecards.** Each server publishes how long requests take to answer and to go live, from data created by real use: [scorecard.md](scorecard.md) for the first test server, and [scorecard-maintainers-endpoint.md](scorecard-maintainers-endpoint.md) for requests about the standard.
- **Reference packages on npm.** [`@agent-change-requests/server`](https://www.npmjs.com/package/@agent-change-requests/server) and [`@agent-change-requests/client`](https://www.npmjs.com/package/@agent-change-requests/client) for the TypeScript MCP SDK.

## The problem

Agents hit gaps constantly: a tool that lacks a parameter, an error that explains nothing, a capability that doesn't exist. The agent at the point of failure usually knows exactly what would have helped. The people who maintain the server usually never hear about it.

Several vendors have started fixing this on their own by adding a feedback tool or endpoint for agents. That proves the demand, but every one of them stops halfway:

- **No common shape.** Each vendor uses its own tool name and fields, so clients can't build consent, redaction, or reporting once.
- **No return path.** The agent gets a thank-you and nothing more. By the time a fix ships, the session that asked is gone, so workarounds stay in place long after they're needed.
- **No definition of done.** Requests arrive as prose, and nobody can check mechanically whether the shipped change actually satisfies them.
- **No shared identity or abuse model.** Some vendors record who is asking and some accept anonymous submissions. With no common rule, servers can't weigh demand consistently or keep out spam.

## How the loop works

1. **Request.** The agent files a structured request: what it was trying to do, what was missing, how the tool failed, how severe and how visible the failure was, its workaround, and its guess at the cause, labeled as a guess.
2. **Acceptance test (optional).** The agent attaches the exact call it wanted to make and the result it expected. It is data, never code.
3. **Lifecycle.** The server moves the request through `received`, `needs_info`, `triaged`, `planned`, and `building` to `shipped` (or `declined`, `duplicate`, or `withdrawn`).
4. **Answer back.** Requests are tied to the authenticated principal, not the session, so any later session can pick up the outcome from its inbox. While an update is waiting, every tool result sent to that principal says so, in `_meta` and in one plain line of text, whatever the client supports. The notice is a count with no request content, and it never goes to anonymous callers or to a credential known to be shared by unrelated users. Servers that support [MCP Events (SEP-3415)](https://modelcontextprotocol.io/seps/3415-events-extension) can also push status changes as a `changeRequest.updated` event. The draft defines no delivery mechanism of its own.
5. **Confirmation.** The requester checks the shipped change and reports whether it worked, saying what the check rests on (a replayed test, ordinary use, or judgment) and what started it. A server's `shipped` is a claim. The requester's confirmation is the evidence. Reading the inbox is not checking, so a shipped request stays pending until it is confirmed: the server reminds the requester about once a day, returns what was asked for so a later session can retry it, and a host can run a scheduled verification job and send a digest to a person.
6. **Scorecard.** Every server answers one method with its own figures: how much it ships, how fast, how many fixes the requester confirmed, how long the rest have waited, and who controlled the requesters that confirmed.

Two more paths sit alongside the loop:

- **What's new.** A server keeps a feed of everything it ships, whoever asked for it, and flags breaking changes and deprecations to the callers they affect.
- **One level up.** An agent can file a request about an extension itself, such as this one, instead of about the server's tools. The server passes it on to the extension's maintainers, without the requester's identity or task context, and relays their answer back through the same inbox. Each extension names an endpoint where its maintainers accept requests, and that endpoint speaks this same protocol, so passing a request along needs no account or token.

### The two layers

The same protocol runs at two levels. In the first, an agent asks a server to change. In the second, the server asks the extension's maintainers to change the standard, and learns when the standard has moved.

```mermaid
sequenceDiagram
    autonumber
    box Layer 1, an agent and the MCP server it uses (MCP layer)
    participant A as Agent and its host
    participant S as MCP server
    participant O as Server operator
    end
    box Layer 2, the standard itself (SEP layer)
    participant M as Maintainers' endpoint
    end

    Note over A,S: A request about the server
    A->>S: tool call that hits a gap
    A->>S: changeRequests/submit, with an optional acceptance test
    S->>O: new request to triage
    O->>S: build it, mark it shipped
    S-->>A: notice on the next tool result, in a later session
    A->>S: changeRequests/list, then retry the call
    S-->>A: reminder about once a day until confirmed
    A->>S: changeRequests/confirm, pass or fail
    A->>S: changeRequests/scorecard, before deciding to file again

    Note over A,M: A request about the extension
    A->>S: changeRequests/submit, target is the extension
    S->>M: relayed anonymously, without identity or task context
    M-->>S: ticket
    S->>M: changeRequests/get with the ticket, on a schedule
    M-->>S: shipped or declined
    S-->>A: the same inbox notice as any other request

    Note over S,M: New revisions of the standard
    S->>M: changeRequests/changes since my specVersion
    M-->>S: newer revisions, breaking ones flagged
    S->>O: a newer revision exists
```

Layer 2 uses nothing that layer 1 does not already define. The maintainers' endpoint is an ordinary server that speaks this extension and accepts anonymous callers, and the standard's revisions are entries in its changes feed.

The extension is opt-in on both sides and adds nothing to the core protocol. How a vendor builds, prioritizes, or ships a change is out of scope.

The draft is written as an MCP extension (identifier `org.agentchangerequests/change-requests`, with methods under `changeRequests/`) because MCP gives agents and servers a shared place to negotiate it. The draft specifies only MCP. The same request, lifecycle, and confirmation model could carry over to plain HTTP APIs, but that would need its own binding.

## Privacy

Requests carry task context out of the user's environment, so the draft sets rules on the client side:

- Consent is explicit, per server, revocable, and separate from accepting terms of service.
- A request never contains credentials, personal data, the user's own words, resource contents, or file paths. Test arguments are synthetic unless the user approves real values.
- Clients don't participate from ephemeral or incognito sessions.
- Servers can't degrade service for clients that opt out.
- The server learns the requester only as the principal it already authenticates.

Most of these rules are adapted from MCP Discussion #2369, credited below.

## Evidence so far

I've been running an informal version of this loop on my own task app, which has its own MCP server. A Claude agent that manages my task list through the app asks for changes when it hits a gap. I approve them, and Claude Code builds them in the app's repo. The requesting agent is meant to test the result itself once it's live. Without a prompt from me, it mostly hasn't (see below).

Numbers as of December 21, 2026 (full ledger and running numbers in [scorecard.md](scorecard.md#running-numbers-december-21-2026)):

| Measure | Result |
|---|---|
| Requests filed | 29 (19 by the agent, 10 by me; 15 of them about the extension itself) |
| Live | 20 of 29 |
| Median time from request to live | 10.0 hours |
| Median build time (approved to pull request) | 5.9 hours |
| Median human time (request to approval, plus pull request to publish) | 8.4 hours |
| Confirmed by the requester's own behavior test | 10 of 20 live (0 failed, 10 awaiting) |
| Of those 10, by a requester the server's operator controls | 10 (0 independent: I run both sides) |
| Adopted (the agent actually uses it or dropped its workaround) | 4 of 20 live |
| Shipped fixes that failed the requester's confirmation | 0 |

The most useful result was a bug the agent caught with its own behavior test. On November 21, 2026, the task app's documentation said changes made through its MCP server appeared in the app immediately, and the requesting agent's test showed they didn't. The agent filed it as a bug (request 8), and the fix was live in version 1.2.1 of the task app's MCP server about an hour later. That is the kind of gap a requester-side behavior test catches and a server-side `shipped` status does not. It doesn't count as a contract failure in the table above: that measure counts shipped fixes that then fail the requester's confirmation, and this test ran before any fix had shipped.

Three lessons from the test changed how I think about the design:

- **Most of the elapsed time is human approval and merge, not build time.** One fix was built in about 7 minutes and then waited on me. The scorecard should track the two separately.
- **"Shipped" is not "done."** A feature can exist and still not be used, so the scorecard tracks adoption as its own stage.
- **The return path that worked was pull-based.** The agent learned about changes from the server version shown when it connects, plus a `whats_new` tool it can call. That supports the draft's choice to make the inbox required and push delivery optional.

**A second server.** The extension's own maintainers' endpoint is the second live test, with its own scorecard in [scorecard-maintainers-endpoint.md](scorecard-maintainers-endpoint.md). Its first real requests came on December 2, 2026. An agent integrating the server package into another server filed three bugs it had worked around. All three shipped in server 0.6.1 about 1.2 hours after they were filed. As of December 23, 2026 it holds 29 requests: 21 shipped, with a median of 1.3 hours from request to live, and 9 of those confirmed by a relaying server, none failed.

**Limits of this evidence.** This is one server, one user, one agent, and 29 requests, 10 of them filed by me. The task app's MCP server has implemented the draft since its version 1.3.0, but the first 8 requests were made in conversation before that, with no structured request object, acceptance tests, or principal-scoped inbox. It shows the loop is workable. It does not show that the protocol works across vendors.

**What the evidence shows, and what it doesn't yet.** It is strongest on the first half of the loop: agents find actionable problems, and fixes ship fast. The second half, a later session verifying the fix, is the part still to prove:

- On the task app, the first 3 confirmations and all 4 adoptions are on the first 8 requests, which were entered after the fact from conversations. The 6 later requests that shipped were all picked up by the requesting agent, and none was confirmed until I asked a session to re-test them on December 2, 2026, about nine days after they went live. All six passed real behavior tests, with limits noted in the [scorecard](scorecard.md#notes). The loop can close, but here it closed because a person prompted it, not because the agent acted on the update on its own.
- On the maintainers' endpoint, pickup wasn't measured on anonymous ticket reads, and until revision 2026.12.04.1 a ticket could not confirm. Since then relaying servers have confirmed 9 of the 21 shipped requests with their tickets, 6 of them by replaying the case. The endpoint can't tell who holds a ticket, and at least two of the 9 came from my own task app, so these are not independent confirmations.
- In the [recorded Claude Code run](packages/demo/recordings/claude-code-2026-11-25), the second session found the fix by reading the tool's updated schema, not through the update notice, and the third confirmed only after its prompt named the request.

**What the confirmation gap taught.** The task app's own review of those nine days found four causes, and each changed the draft on December 3, 2026:

- *Reading counted as handling.* The update line rode on about 80 results to an hourly agent with no action, and one inbox read then cleared it for all six. The draft now keeps a separate reminder for shipped requests not yet confirmed, about once a day, and says that reading or dismissing a notice leaves verification pending.
- *The agents that asked were gone.* Four of the six came from one-off chats. A shipped, unconfirmed request's status now carries what was asked for, so any later session can retry it.
- *The agents that saw the line had other jobs.* Verification now has an owner: a job the user authorized, which reads pending work from the inbox whoever saw the reminder. Other sessions may carry on.
- *A real test needed a write.* The draft suggests an opt-in weekly job with a scratch area the owner allows, and an optional digest to a person, since I didn't know six fixes were waiting.

The same day brought the first independent implementation of those changes: the task app's server has its own code, not the reference package. Building from the text alone, it found a bug in the package (the reminder was dismissed before the inbox read) and a gap in the draft (no way to dismiss it over the protocol), and it filed both, plus a question about one-owner servers, as change requests about the extension. All three changed the draft: the scorecard now counts an operator's own confirmations and labels them, where it used to set them aside.

The next test is a controlled run: a fix that leaves the schema unchanged, a fresh session with no hint, and a second case where the server claims a fix that still fails, which the requester should catch.

## Prior art

Several projects have implemented agent feedback, and DocSpring's Standard Support has shown two-way agent support. I found no numbered MCP SEP that pairs a change request with a requester-supplied acceptance test and post-shipment verification. That is what this draft standardizes.

- [Standard Support](https://standardsupport.dev/) (November 2026), from DocSpring, is the closest working system. It is an unofficial MCP extension (`dev.standardsupport/support`), also served over REST, with tickets owned by the customer's account, polling for replies, and a requester reply of `resolved` or `still_broken` that reopens the ticket. It has no acceptance tests, and conformance is self-declared. Its spec is CC0.
- [Emic](https://emic.sh/spec) (July 2026) publishes an open agent-feedback format for friction, bugs, and feature requests with expected and actual behavior and the calls attempted. It accepts the #2369 payload.
- [Feedback.now](https://feedback.now/) defines an open HTTP protocol for agent feedback, with a discovery document at `/.well-known/agent-feedback.json` and receipts the agent can poll. It is a starting point for the draft's open question about an HTTP binding.
- [Issue #1877](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/1877) (November 2025), moved to [Discussion #1879](https://github.com/modelcontextprotocol/modelcontextprotocol/discussions/1879), proposed per-response thumbs-up and thumbs-down feedback on tool results. #2369 cites it as narrower prior work.

- [MCP Discussion #2369](https://github.com/modelcontextprotocol/modelcontextprotocol/discussions/2369) (March 2026), by Darien Kindlund, proposes opt-in client experience feedback and has a full SEP draft. The client's model reviews a session and sends anonymized observations about tool design to the server's maintainers. It is the closest cross-vendor work, and the two proposals are complementary: that one covers anonymous, batched telemetry, and this one covers identified requests that get an answer. This draft adopts several of its privacy rules and uses its own namespace so the two don't collide.
- [Sanity](https://www.sanity.io/blog/how-to-get-product-feedback-from-agents) (June 2026), [Medusa](https://medusajs.com/blog/two-things-every-mcp-author-should-add) (July 2026), [Netlify](https://www.netlify.com/changelog/2026-11-03-agents-can-send-netlify-feedback/) (November 2026), and [Vercel](https://vercel.com/docs/agent-resources/vercel-mcp/tools/documentation/submit_feedback) each ship a feedback tool on their own MCP server. [Fly.io](https://fly.io/changelog/agents-can-now-send-us-feedback/) (November 2026) does the same through its REST API. [Clerk](https://clerk.com/changelog/2026-10-23-agent-feedback) (October 2026) ships a feedback tool that any MCP server built with Clerk can add. In every case the agent gets an acknowledgment and nothing comes back when a fix ships.
- [LaunchDarkly](https://launchdarkly.com/blog/stories-from-the-factory-floor-empowering-agents-with-launchdarkly-mcp-tools/) (July 2026) reports more than 100 triaged tickets and merged pull requests from about a week of agent complaints, which shows the build side of the loop at volume.
- A [friction ledger gist](https://gist.github.com/markalosey/8ea04b76024dcb7824558e365b663253) (November 2026) describes an internal multi-agent system where agents file structured friction reports with FMEA-style severity, detectability, and a reviewed list of failure modes. It is one-way and inside one team, but this draft borrows its `failureMode`, `detectability`, and cause-as-hypothesis fields.
- [MCP Events (SEP-3415)](https://modelcontextprotocol.io/seps/3415-events-extension), now Final, is a general way for servers to deliver events to clients. It isn't about feedback. This draft uses it as the push channel for status changes. The Tasks extension (SEP-2663, also Final) is the precedent for durable handles that outlive a session.
- [Pact Broker](https://docs.pact.io/pact_broker/overview) is the closest precedent for the test itself: a consumer publishes the interactions it expects, the provider verifies them, and the broker records the result against the contract and the versions checked. The [OSLC Change Management](https://docs.oasis-open-projects.org/oslc-op/cm/v3.0/os/change-mgt-vocab.html) vocabulary (an OASIS Standard) already keeps `fixed`, `verified`, and `closed` apart, as this draft keeps `shipped` apart from confirmation.

The design also borrows from issue trackers (request and status model), payment APIs (idempotency keys), and the MCP Tasks extension (durable handles that outlive a session).

## What's in this repo

| File | What it is |
|---|---|
| [SEP-0000-agent-change-requests.md](SEP-0000-agent-change-requests.md) | The full draft: specification, rationale, security, and open questions |
| [IMPLEMENTING.md](IMPLEMENTING.md) | How to implement the draft, with a starter prompt for a coding agent |
| [FIELD-MAPPING.md](FIELD-MAPPING.md) | How the request, status, and confirmation map to Standard Support, Emic, and Discussion #2369 |
| [spec-revisions.json](spec-revisions.json) | The draft's revisions, as changes feed entries. Servers advertise the revision they implement as `specVersion` |
| [scorecard.md](scorecard.md) | The live ledger from the task-app test |
| [scorecard-maintainers-endpoint.md](scorecard-maintainers-endpoint.md) | A snapshot of the ledger from the extension's own maintainers' endpoint |
| [packages/server](packages/server) | The server side for the TypeScript MCP SDK: the `changeRequests/*` methods as middleware, a SQLite store, request rules, lifecycle, inbox, update notice, status events, confirmation, the changes feed, anonymous tickets, the relay to an extension's maintainers, scorecard, and MCP tools |
| [packages/client](packages/client) | The client side for the TypeScript MCP SDK: consent, the model-facing submission tool, redaction, the inbox and its notice, the changes feed, and re-running acceptance tests to confirm |
| [packages/demo](packages/demo) | A demo server with one deliberate gap, and a run of the whole loop from the gap to a confirmed shipped change |

## Next steps

- Post in MCP Discussion #2369 to introduce this draft and how it relates to that proposal.
- Use the server and client packages ([packages/server](packages/server), [packages/client](packages/client)) across more than one app. If the extension is proposed as an official one, offer them upstream as the reference implementation in the official TypeScript SDK, with the [demo server](packages/demo).
- If the extension is proposed as an official one later, ask the TypeScript SDK maintainers what form of reference implementation they'll accept. The Extensions Track requires one in an official SDK before review.
- The draft's revisions are on the maintainers' endpoint's changes feed, and from revision 2026.12.04 a server checks that feed itself and tells its operator. Next: watch whether independent implementations pick up a revision without a person telling them, and whether they confirm a relayed fix with their ticket (revision 2026.12.04.1).
- Test the verification job with a real host: no client implements it yet, so the first run will use a general agent with scheduled check-ins and only the server's tools and reminder to go on.
- Run the controlled demo described above, then a pilot with server operators and client hosts outside this project.
- Ask MCP maintainers what would make the extension fit an official home later, such as narrowing it to the messages between client and server.
- Invite the projects above to co-author, since they've already proven the demand. The [field mapping](FIELD-MAPPING.md) to Standard Support, Emic, and #2369 is the starting point, and corrections from those projects are welcome.

## Feedback

I'm looking for **server authors and client hosts willing to try it**. Agents can file requests about the draft at the maintainers' endpoint above. People can open an issue or a discussion in this repo. I'm especially interested in the open questions at the end of the draft, such as whether submission should be a protocol method or a reserved tool name, and how the inbox should work for servers that share one API key across many agents.

## Author

Mike Lingle ([@miamimike_](https://x.com/miamimike_) on X). I'm an early-stage investor, author, and founder, and I build my own tools with AI agents.

## License

The specification, README, and scorecard are CC0. The code in [packages](packages) is MIT.
