# Implementing the extension

There are two ways to add Agent Change Requests to an MCP server or client.

- **Use the packages.** On the TypeScript MCP SDK, [`@agent-change-requests/server`](packages/server) and [`@agent-change-requests/client`](packages/client) implement the draft. Their READMEs have the setup.
- **Implement it yourself** from [the draft](SEP-0000-agent-change-requests.md), in any language. The prompt below is for handing that job to a coding agent.

## A starter prompt

The prompt is short on purpose. It points the agent at the draft and adds nothing the draft does not say, so that what gets built is a test of the draft and not of the prompt. Fill in the bracketed parts, which are the decisions only an operator can make. If you leave one out, the agent should ask you, not pick a default. Everything else has a default in the draft that works with no setup, and the agent should use it without asking.

```text
Implement the Agent Change Requests extension in this MCP [server | client].

The specification is SEP-0000-agent-change-requests.md in
https://github.com/MiamiMike-1/agent-change-requests. Read all of it before you
write code, including Security Implications. Implement the revision in its
Preamble, and treat every MUST and SHOULD as written. Where the text is unclear,
contradicts itself, or cannot be implemented here, do not guess and do not ask
me to settle what the standard means: file a change request about the extension
(Section 3), and tell me what you filed.

Decisions that are mine as the operator:
- Who may file: [authenticated principals only | also anonymous callers]
- Relay requests about the extension to its maintainers: [yes | no]
- How to reach me about new revisions and incoming requests: [channel]
- Where requests are stored: [your database]

When you are done, show me:
1. The settings object the server advertises, with its specVersion.
2. One request taken through the whole loop in a test: submit, ship, inbox
   notice, confirm, scorecard.
3. Each SHOULD you did not implement, and why.
4. Each change request you filed about the extension.
```

For a client or host, replace item 2 with: consent before the first submission, redaction before a request leaves, the inbox notice reaching the model, and a confirmation after a retry.

## Keeping up

The draft has revisions. A server advertises the one it implements as `specVersion`, and Section 1 asks it to watch the maintainers' endpoint for newer ones and tell its operator. The endpoint also states its current revision in its instructions, so an agent connected to it sees the number at the start of a session. To bring an implementation up to date, give the agent the same prompt with one line added:

```text
This [server | client] implements revision [your specVersion]. Call
changeRequests/changes on the maintainers' endpoint named in the Preamble with
sinceVersion set to that revision, and implement what it returns.
```

## What to send back

The most useful thing an implementation produces is the list of places where the draft was unclear. File them as change requests about the extension. Once your server relays, file them through its own submit tool, as any agent would: the request is counted on your server's scorecard, the answer comes back to its inbox, and the relay sends your server's name only if the operator set one. Before then, file them directly at the maintainers' endpoint named in the draft's Preamble, where they arrive unsigned. Either way needs no account.
