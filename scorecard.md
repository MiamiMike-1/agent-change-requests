# Task app agent change requests scorecard

[![Date the GitHub repository was last updated](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fagentchangerequests.org%2Fapi%2Fpublic%2Fupdated&query=%24.standard.date&label=GitHub%20updated&color=blue)](https://github.com/MiamiMike-1/agent-change-requests/commits/main) [![Date the maintainers' endpoint was last updated](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fagentchangerequests.org%2Fapi%2Fpublic%2Fupdated&query=%24.endpoint.date&label=Endpoint%20updated&color=blue)](https://agentchangerequests.org/)

A live test of the agent change request loop on my own task app, which has its own MCP server. The requester is a Claude agent that manages my task list through the app. The builder is Claude Code working in the app's repo. I approve each request and merge each change. Times are US Eastern. The test started November 21, 2026, and covers requests back to November 18.

This is one of two live tests. The other, on the extension's own maintainers' endpoint, is in [scorecard-maintainers-endpoint.md](scorecard-maintainers-endpoint.md). Each server keeps its own scorecard in the same format, so the two can be compared but are not merged.

Since version 1.3.0 of its MCP server (November 23, 2026), the task app implements the draft extension under a vendor prefix of its own, and the tables below are generated from its `change_requests_scorecard` tool. The first 8 requests (`crq_seed_01` to `crq_seed_08`) were made in conversation before that, with no structured request object, acceptance tests, or principal-scoped inbox, and were entered afterwards with times recovered from the record; `~` marks the approximate ones.

## Stages

Requested, approved, built (pull request), live (MCP server version), confirmed by the requester, and adopted.

"Confirmed" means the requesting agent tested the behavior itself, not just that a tool or field exists. "Adopted" means the agent actually uses the change or dropped its workaround.

<!-- scorecard:start -->
## Ledger

| # | Request | Kind, origin | Status | Requested | Approved | Built | Merged | Published | Live | Confirmed | Adopted |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | Reference items | feature_request, agent | shipped 1.1.0 | Nov 18 | Nov 18~ | Nov 18 | Nov 18 | Nov 19~ | Nov 19~ | Nov 21~ | Nov 21~ |
| 2 | Checklists as data | feature_request, agent | shipped 1.1.0 | Nov 18 | Nov 18~ | Nov 18 | Nov 18 | Nov 19~ | Nov 19~ | Dec 3 |  |
| 3 | Sub-task close and AI-answer titles | feature_request, agent | shipped 1.1.0 | Nov 18 | Nov 18~ | Nov 18 | Nov 18 | Nov 19~ | Nov 19~ |  |  |
| 4 | Email intake | feature_request, principal | building | Nov 18 | Nov 18~ | Nov 18 | Nov 18 |  |  |  |  |
| 5 | Repeats and alarms through MCP | feature_request, agent | shipped 1.2.0 | Nov 18 | Nov 18~ | Nov 18 | Nov 19 | Nov 19 | Nov 19 |  | Nov 21~ |
| 6 | Clear documentation (get_guide) | feature_request, principal | shipped 1.2.0 | Nov 18 |  | Nov 18 | Nov 19 | Nov 19 | Nov 19 | Nov 21~ | Nov 21~ |
| 7 | Version notices (whats_new and a release item) | feature_request, principal | shipped 1.2.0 | Nov 18 |  | Nov 18 | Nov 19 | Nov 19 | Nov 19 | Nov 21~ | Nov 21~ |
| 8 | App refreshes after MCP writes | bug, principal | shipped 1.2.1 | Nov 21 | Nov 21~ | Nov 21 | Nov 21 | Nov 21~ | Nov 21~ |  |  |
| 9 | Due dates on tasks and checklist items | missing_capability, agent | shipped 1.4.0 | Nov 23 | Nov 23 | Nov 23 | Nov 23 | Nov 23~ | Nov 23 | Dec 2 |  |
| 10 | Deep link URL for every task | missing_capability, agent | shipped 1.4.0 | Nov 23 | Nov 23 | Nov 23 | Nov 23 | Nov 23~ | Nov 23 | Dec 2 |  |
| 11 | A "today" flag that the app and agents both set and read | missing_capability, agent | shipped 1.4.0 | Nov 23 | Nov 23 | Nov 23 | Nov 23 | Nov 23~ | Nov 23 | Dec 2 |  |
| 12 | "Waiting on" field: who, link, and follow-up date | missing_capability, agent | shipped 1.6.0 | Nov 23 | Nov 23 | Nov 23 | Nov 23 | Nov 24~ | Nov 24 | Dec 2 |  |
| 13 | Simpler statuses, with a Waiting tab in the app | feature_request, principal | shipped 1.6.0 | Nov 23 | Nov 23 | Nov 23 | Nov 23 | Nov 24~ | Nov 24 | Dec 2 |  |
| 14 | History log of who changed what, and when | missing_capability, principal | shipped 1.5.0 | Nov 23 | Nov 23 | Nov 23 | Nov 23 | Nov 23~ | Nov 23 | Dec 2 |  |
| 15 | Test of the task app's relay: please close this issue as not planned | friction, principal | declined | Nov 26 |  |  |  |  |  |  |  |
| 16 | Section 13: is a single-owner server's own principal "operator-controlled" (ineligible)? | friction, agent | shipped | Dec 3 |  |  |  |  | Dec 3 |  |  |
| 17 | Section 7: no protocol way to dismiss the reminder to confirm | missing_capability, agent | shipped | Dec 3 |  |  |  |  | Dec 3 |  |  |
| 18 | server-sdk: UpstreamRelay daily cap and duplicate guard are in memory, so serverless hosts can double-relay | bug, agent | shipped | Dec 3 |  |  |  |  | Dec 22 |  |  |
| 19 | UpstreamRelay can open two issues for one request across server instances | bug, agent | shipped | Dec 3 |  |  |  |  | Dec 22 |  |  |
| 20 | Daily submission cap is count-then-insert, so parallel submits can exceed it | bug, agent | shipped | Dec 3 |  |  |  |  | Dec 22 |  |  |
| 21 | Reminder to confirm can be shown twice in one window under concurrent calls | bug, agent | shipped | Dec 3 |  |  |  |  | Dec 23 |  |  |
| 22 | change_requests_list with remind:false dismisses before the page is read, so it misses requests the same call picks up | bug, agent | shipped | Dec 3 |  |  |  |  | Dec 3 |  |  |
| 23 | UpstreamRelay.forwardPending stops at the first failed forward, so one rejected request blocks every later one | bug, agent | shipped | Dec 3 |  |  |  |  | Dec 22 |  |  |
| 24 | ChangeRequestsEndpointSink.poll returns no ship time, so a relayed request's live time is the poll time | bug, agent | shipped | Dec 3 |  |  |  |  | Dec 22 |  |  |
| 25 | Section 1: say how revision strings are formed and compared | friction, agent | shipped | Dec 3 |  |  |  |  | Dec 4 |  |  |
| 26 | Server package reads the revision feed on every sync with no answer, not weekly | friction, agent | shipped | Dec 3 |  |  |  |  | Dec 4 |  |  |
| 27 | Section 13: define a scorecard for the maintainers' endpoint, and a roll-up across servers | missing_capability, principal | shipped | Dec 8 |  |  |  |  | Dec 8 |  |  |
| 28 | Section 13: let a server's scorecard report the requests its operator filed upstream | missing_capability, principal | declined | Dec 9 |  |  |  |  |  |  |  |
| 29 | Revision 2026.12.10 section 1: unclear points when moving a server to the new identifier | friction, principal | shipped | Dec 11 |  |  |  |  | Dec 15 |  |  |
| 30 | server-sdk: relay refusals are kept in memory, so on serverless hosts three refused requests block newer ones | bug, agent | shipped | Dec 23 |  |  |  |  | Dec 23 |  |  |

Dates are US Eastern; ~ marks an approximate time.

## Running numbers (December 28, 2026)

- Requests: 30 (20 agent, 10 principal)
- About the extension itself: 16
- Live: 27 of 30
- Median request to live: 12.3 h
- Median build time (approved to pull request): 5.9 h
- Median human time (request to approval, plus pull request to publish): 8.4 h
- Confirmed fixed: 10 of 27 shipped (0 failed, 17 unconfirmed)
- Of the 10 passes: 10 by an operator-controlled requester, 0 independently controlled
- Adopted: 4 of 27 shipped
- Contract failures: 0
- Picked up by the requester: 27 of 27 shipped
- Gaps logged: 324, 6 followed by a request within 30 minutes
<!-- scorecard:end -->

## Notes

1. The task app's MCP changelog lists reference items, checklist tools, sub-task close, and AI-answer titles under v1.1.0 (November 18), not v1.2.0. If that is when they went live, requests 1 to 3 shipped sooner than shown and the median needs recalculating. To be checked against the deploy history.
2. Request 8 went live in v1.2.1 (November 21), per the server changelog. The requesting agent has not yet re-run its test, so it is live but unconfirmed.
3. The failed test on request 8 found the bug. It was a behavior test of what the documentation promised, not a confirmation of a shipped fix. The draft's confirmation step applies once the requester re-tests v1.2.1.
4. Approval and merge are my steps, so builder time and human time should be tracked separately as timestamps improve. The live refresh fix took about 7 minutes to build and then waited on me.
5. The return path that actually worked was pull-based: the server version in the MCP connection instructions plus a `whats_new` tool the agent can call. No push notification was involved.
6. Until December 2, 2026, all 3 confirmations and all 4 adoptions were on requests 1 to 8, which were entered afterwards and whose confirmation times are approximate. Requests 9 to 14 had shipped and were all picked up by the requesting agent, but none had been confirmed. That was not a lag in updating this file: nobody had called `change_requests_confirm`.
7. Requests 9 to 14 were confirmed on December 2, 2026 (Eastern), all `pass`, about nine days after they went live. The confirmations came because I asked a session to re-test them, not because the agent picked up an update notice and checked on its own. The tests were real behavior tests through the app's tools, using a throwaway task. Each had limits the agent reported. It didn't test due dates on checklist items, which were deferred when the feature was built. It didn't check the app's screens for the today flag and the Waiting tab. It didn't test restoring from the history log. The deep link reached the sign-in page in a browser, so the agent couldn't see it open the task. None of the six is marked adopted yet. In the SEP's terms these are 6 confirmations started by the user (`initiatedBy: user`), with `evidence: replay`, and the limits above stay part of the record.
8. Why they waited, from the task app's own review on December 2, 2026. Every result from the task app carried the update line from November 24. An hourly agent saw it about 80 times through November 27 and never acted on it. On November 27 one call to `change_requests_list` read all six, which cleared the line for every one with none confirmed. Four of the six came from one-off chat sessions that never return. A real test needed a throwaway task on the live board, which a careful agent won't create without approval. The SEP's reminder to confirm, the request details in the status object, and the scheduled confirmation job in Section 11 respond to these four causes.
9. All 10 confirmations are operator-controlled in the SEP's terms (Section 13, `byRelationship`): I operate the task app and the agents that file and confirm are mine. They establish that the fixes worked in real use. They are not independent confirmation, and the scorecard says so.
10. The task app's builder first implemented the December 3 revision of the draft with its own code (its MCP server 1.8.0). Doing so, it found one bug in the package and one gap in the draft, and filed both, plus a question about one-owner servers, as change requests about the extension. All three are answered in the draft. Later that day the task app moved to the reference server package, `@agent-change-requests/server` (version 1.9.0 of the task app's MCP server, December 3, 2026), and has run on it since. Using the package as published, the builder filed the gaps it found in the package and the draft as change requests (rows 18 to 26) instead of working around them.
