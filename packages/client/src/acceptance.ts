/**
 * Re-runs an acceptance test against the server, under the client's own
 * authorization (SEP section 11), and checks the expected result.
 */
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { AcceptanceTest } from "./types.js";

export interface TestRun {
  outcome: "pass" | "fail";
  /** Why a test failed, for the confirmation note. Never includes result content. */
  reasons: string[];
}

interface ContentLike {
  type?: string;
  text?: string;
  resource?: { text?: string };
  content?: { type?: string; text?: string };
}

function textOf(items: ContentLike[] | undefined): string {
  return (items ?? [])
    .map((c) => c.text ?? c.resource?.text ?? c.content?.text ?? "")
    .filter(Boolean)
    .join("\n");
}

const validator = new AjvJsonSchemaValidator();

/** The test itself cannot be evaluated as written (its expected schema, say). */
export class AcceptanceTestError extends Error {}

export async function runAcceptanceTest(client: Client, test: AcceptanceTest): Promise<TestRun> {
  const reasons: string[] = [];
  let isError = false;
  let text = "";
  let structured: unknown;

  try {
    const params = (test.call.params ?? {}) as Record<string, unknown>;
    if (test.call.method === "tools/call") {
      const result = (await client.callTool(params as { name: string; arguments?: Record<string, unknown> })) as {
        isError?: boolean;
        content?: ContentLike[];
        structuredContent?: unknown;
      };
      isError = result.isError === true;
      text = textOf(result.content);
      structured = result.structuredContent;
    } else if (test.call.method === "resources/read") {
      const result = await client.readResource(params as { uri: string });
      text = textOf(result.contents as ContentLike[]);
    } else if (test.call.method === "prompts/get") {
      const result = await client.getPrompt(params as { name: string; arguments?: Record<string, string> });
      text = textOf(result.messages.map((m) => m.content as ContentLike));
    } else {
      // Not a call this client can make: nothing was sent, so nothing passed.
      return { outcome: "fail", reasons: [`unsupported method ${String(test.call.method)}`] };
    }
  } catch (error) {
    // The server's error answer counts as an error result. A call that never got an
    // answer (a dropped connection, a timeout, a client fault) did not run: it is not a
    // verdict on the fix, so it fails the check instead.
    // -32000 is also a server-defined error code: only the SDK's own "Connection closed"
    // means no answer came. -32001 is the SDK's local timeout.
    const code = (error as { code?: unknown } | null)?.code;
    const closed = code === -32000 && /connection closed/i.test(error instanceof Error ? error.message : "");
    if (typeof code !== "number" || closed || code === -32001) throw error;
    isError = true;
  }

  const expect = test.expect ?? {};
  const wantError = expect.isError ?? false;
  if (isError !== wantError) reasons.push(wantError ? "expected an error, got a result" : "the call returned an error");
  for (const needle of expect.textContains ?? []) {
    if (!text.includes(needle)) reasons.push("the text did not contain an expected string");
  }
  if (expect.structuredContentSchema) {
    if (structured === undefined) {
      reasons.push("no structured result");
    } else {
      let check: { valid: boolean };
      try {
        check = validator.getValidator(expect.structuredContentSchema as never)(structured);
      } catch (error) {
        // A schema that cannot be compiled is a fault in the test, not in the fix.
        throw new AcceptanceTestError(`the expected schema cannot be used: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!check.valid) reasons.push("the structured result did not match the expected schema");
    }
  }
  return { outcome: reasons.length === 0 ? "pass" : "fail", reasons };
}
