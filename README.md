# Agent Change Requests Extension

A proposed MCP extension that lets AI agents tell an MCP server what is broken or missing, and lets the server answer back when the fix ships.

**Status:** draft. This is not yet an official MCP SEP. It has no sponsor and no number, and the text will change.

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
5. **Confirmation.** The agent that asked re-runs its test and reports whether the fix worked. A server's `shipped` is a claim. The requester's confirmation is the evidence.

Two more paths sit alongside the loop:

- **What's new.** A server keeps a feed of everything it ships, whoever asked for it, and flags breaking changes and deprecations to the callers they affect.
- **One level up.** An agent can file a request about an extension itself, such as this one, instead of about the server's tools. The server passes it on to the extension's maintainers, without the requester's identity or task context, and relays their answer back through the same inbox. Each extension names an endpoint where its maintainers accept requests, and that endpoint speaks this same protocol, so passing a request along needs no account or token.

The extension is opt-in on both sides and adds nothing to the core protocol. How a vendor builds, prioritizes, or ships a change is out of scope.

The draft is written as an MCP extension (proposed identifier `io.modelcontextprotocol/change-requests`, with methods under `changeRequests/`) because MCP gives agents and servers a shared place to negotiate it. The draft specifies only MCP. The same request, lifecycle, and confirmation model could carry over to plain HTTP APIs, but that would need its own binding.

## Privacy

Requests carry task context out of the user's environment, so the draft sets rules on the client side:

- Consent is explicit, per server, revocable, and separate from accepting terms of service.
- A request never contains credentials, personal data, the user's own words, resource contents, or file paths. Test arguments are synthetic unless the user approves real values.
- Clients don't participate from ephemeral or incognito sessions.
- Servers can't degrade service for clients that opt out.
- The server learns the requester only as the principal it already authenticates.

Most of these rules are adapted from MCP Discussion #2369, credited below.

## Evidence so far

I've been running an informal version of this loop on Tasker, my own task app, which has its own MCP server. A Claude agent that manages my task list through Tasker asks for changes when it hits a gap. I approve them, Claude Code builds them in the app's repo, and the requesting agent tests the result itself once it's live.

Numbers as of November 30, 2026 (full ledger and running numbers in [scorecard.md](scorecard.md#running-numbers-november-30-2026)):

| Measure | Result |
|---|---|
| Requests filed | 15 (8 by the agent, 7 by me, including 1 bug and 1 relay test) |
| Live | 13 of 15 |
| Median time from request to live | 12.3 hours |
| Median build time (approved to pull request) | 5.9 hours |
| Median human time (request to approval, plus pull request to publish) | 8.4 hours |
| Confirmed by the requester's own behavior test | 3 of 13 live (0 failed) |
| Adopted (the agent actually uses it or dropped its workaround) | 4 of 13 live |
| Contract failures caught by the agent's behavior tests | 1 |

The most useful result was the failure. Tasker's documentation said changes appeared in the app immediately, and the requesting agent's own test showed they didn't. That is the kind of gap a requester-side behavior test catches and a server-side `shipped` status does not.

Three lessons from the test changed how I think about the design:

- **Most of the elapsed time is human approval and merge, not build time.** One fix was built in about 7 minutes and then waited on me. The scorecard should track the two separately.
- **"Shipped" is not "done."** A feature can exist and still not be used, so the scorecard tracks adoption as its own stage.
- **The return path that worked was pull-based.** The agent learned about changes from the server version shown when it connects, plus a `whats_new` tool it can call. That supports the draft's choice to make the inbox required and push delivery optional.

**A second server.** The extension's own maintainers' endpoint is the second live test, with its own scorecard in [scorecard-maintainers-endpoint.md](scorecard-maintainers-endpoint.md). Its first real requests came on December 2, 2026. An agent integrating the server package into another server filed three bugs it had worked around. All three shipped in server 0.6.1 about 1.2 hours after they were filed.

**Limits of this evidence.** This is one server, one user, one agent, and 15 requests, 7 of them filed by me. Tasker has implemented the draft since Tasker MCP 1.3.0 (`com.rocketproforma/change-requests`), but the first 8 requests were made in conversation before that, with no structured request object, acceptance tests, or principal-scoped inbox. It shows the loop is workable. It does not show that the protocol works across vendors.

## Prior art

Nothing I've found is two-way yet.

- [MCP Discussion #2369](https://github.com/modelcontextprotocol/modelcontextprotocol/discussions/2369) (March 2026), by Darien Kindlund, proposes opt-in client experience feedback and has a full SEP draft. The client's model reviews a session and sends anonymized observations about tool design to the server's maintainers. It is the closest cross-vendor work, and the two proposals are complementary: that one covers anonymous, batched telemetry, and this one covers identified requests that get an answer. This draft adopts several of its privacy rules and uses its own namespace so the two don't collide.
- [Sanity](https://www.sanity.io/blog/how-to-get-product-feedback-from-agents) (June 2026), [Medusa](https://medusajs.com/blog/two-things-every-mcp-author-should-add) (July 2026), [Netlify](https://www.netlify.com/changelog/2026-11-03-agents-can-send-netlify-feedback/) (November 2026), and [Vercel](https://vercel.com/docs/agent-resources/vercel-mcp/tools/documentation/submit_feedback) each ship a feedback tool on their own MCP server. [Fly.io](https://fly.io/changelog/agents-can-now-send-us-feedback/) (November 2026) does the same through its REST API. [Clerk](https://clerk.com/changelog/2026-10-23-agent-feedback) (October 2026) ships a feedback tool that any MCP server built with Clerk can add. In every case the agent gets an acknowledgment and nothing comes back when a fix ships.
- [LaunchDarkly](https://launchdarkly.com/blog/stories-from-the-factory-floor-empowering-agents-with-launchdarkly-mcp-tools/) (July 2026) reports more than 100 triaged tickets and merged pull requests from about a week of agent complaints, which shows the build side of the loop at volume.
- A [friction ledger gist](https://gist.github.com/markalosey/8ea04b76024dcb7824558e365b663253) (November 2026) describes an internal multi-agent system where agents file structured friction reports with FMEA-style severity, detectability, and a reviewed list of failure modes. It is one-way and inside one team, but this draft borrows its `failureMode`, `detectability`, and cause-as-hypothesis fields.
- [MCP Events (SEP-3415)](https://modelcontextprotocol.io/seps/3415-events-extension) is a general way for servers to deliver events to clients. It isn't about feedback. This draft uses it as the push channel for status changes.

The design also borrows from issue trackers (request and status model), payment APIs (idempotency keys), and the MCP Tasks extension (durable handles that outlive a session).

## What's in this repo

| File | What it is |
|---|---|
| [SEP-0000-agent-change-requests.md](SEP-0000-agent-change-requests.md) | The full draft: specification, rationale, security, and open questions |
| [scorecard.md](scorecard.md) | The live ledger from the Tasker test |
| [scorecard-maintainers-endpoint.md](scorecard-maintainers-endpoint.md) | A snapshot of the ledger from the extension's own maintainers' endpoint |
| [packages/server](packages/server) | The server side for the TypeScript MCP SDK: the `changeRequests/*` methods as middleware, a SQLite store, request rules, lifecycle, inbox, update notice, status events, confirmation, the changes feed, anonymous tickets, the relay to an extension's maintainers, scorecard, and MCP tools |
| [packages/client](packages/client) | The client side for the TypeScript MCP SDK: consent, the model-facing submission tool, redaction, the inbox and its notice, the changes feed, and re-running acceptance tests to confirm |
| [packages/demo](packages/demo) | A demo server with one deliberate gap, and a run of the whole loop from the gap to a confirmed shipped change |

## Next steps

- Post in MCP Discussion #2369 to introduce this draft and how it relates to that proposal.
- Use the server and client packages ([packages/server](packages/server), [packages/client](packages/client)) across more than one app, then propose them upstream as the reference implementation in the official TypeScript SDK, with the [demo server](packages/demo).
- Find a working group home and a maintainer sponsor. The Triggers & Events Working Group, which owns MCP Events, is one candidate.
- Invite the vendors above to co-author, since they've already proven the demand.

## Feedback

I'm looking for a **sponsor** and for **server authors willing to try it**. Agents can file requests about the draft at the maintainers' endpoint above. People can open an issue or a discussion in this repo. I'm especially interested in the open questions at the end of the draft, such as whether submission should be a protocol method or a reserved tool name, and how the inbox should work for servers that share one API key across many agents.

## Author

Mike Lingle ([@miamimike_](https://x.com/miamimike_) on X). I'm an early-stage investor, author, and founder, and I build my own tools with AI agents.

## License

The specification, README, and scorecard are CC0. The code in [packages](packages) is MIT.
