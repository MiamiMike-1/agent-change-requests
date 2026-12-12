import { ChangeRequestError } from "./errors.js";
import { MAX_PAGE_SIZE } from "./store.js";
import { CHANGE_TYPES, STATUSES, type AcceptanceTest, type Impact, type Kind, type ListQuery, type Status, type SubmitInput, type Target } from "./types.js";

export const LIMITS = {
  title: 120,
  description: 4000,
  cause: 500,
  attempts: 5,
  acceptanceTests: 10,
  textContains: 5,
  note: 1000,
  message: 1000,
  summary: 500,
  relayedBy: 100,
} as const;

const TARGET_TYPES = ["tool", "resource", "prompt", "server", "extension"];
const TEST_METHODS = ["tools/call", "resources/read", "prompts/get"];
const FREQUENCIES = ["once", "recurring"];
const SEVERITIES = ["low", "medium", "high"];
const DETECTABILITIES = ["immediate", "eventual", "hidden"];

function fail(message: string): never {
  throw new ChangeRequestError("invalid_params", message);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.trim() === "") fail(`${field} is required.`);
  if (value.length > max) fail(`${field} must be at most ${max} characters.`);
  return value;
}

function optionalString(value: unknown, field: string, max?: number): void {
  if (value === undefined) return;
  if (typeof value !== "string") fail(`${field} must be a string.`);
  if (max !== undefined && value.length > max) fail(`${field} must be at most ${max} characters.`);
}

function optionalEnum(value: unknown, field: string, allowed: readonly string[]): void {
  if (value === undefined) return;
  if (typeof value !== "string" || !allowed.includes(value)) {
    fail(`${field} must be one of ${allowed.join(", ")}.`);
  }
}

function validateTest(test: unknown, index: number): void {
  const at = `acceptanceTests[${index}]`;
  if (!isObject(test)) fail(`${at} must be an object.`);
  optionalString(test.description, `${at}.description`);
  if (!isObject(test.call)) fail(`${at}.call is required.`);
  if (typeof test.call.method !== "string" || !TEST_METHODS.includes(test.call.method)) {
    fail(`${at}.call.method must be one of ${TEST_METHODS.join(", ")}.`);
  }
  if (test.call.params !== undefined && !isObject(test.call.params)) fail(`${at}.call.params must be an object.`);
  if (test.expect === undefined) return;
  if (!isObject(test.expect)) fail(`${at}.expect must be an object.`);
  const expect = test.expect;
  if (expect.isError !== undefined && typeof expect.isError !== "boolean") fail(`${at}.expect.isError must be a boolean.`);
  if (expect.structuredContentSchema !== undefined && !isObject(expect.structuredContentSchema)) {
    fail(`${at}.expect.structuredContentSchema must be an object.`);
  }
  if (expect.textContains !== undefined) {
    if (!Array.isArray(expect.textContains) || expect.textContains.some((s) => typeof s !== "string")) {
      fail(`${at}.expect.textContains must be an array of strings.`);
    }
    if (expect.textContains.length > LIMITS.textContains) {
      fail(`${at}.expect.textContains holds at most ${LIMITS.textContains} strings.`);
    }
  }
}

export interface ValidateOptions {
  kinds: readonly Kind[];
  acceptanceTests: boolean;
}

/** JSON text with every object's keys in order, so two equal values give equal text. */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner) =>
    inner && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : inner,
  );
}

/**
 * Checks a submission against SEP section 3. Throws ChangeRequestError on the first problem.
 * An unrecognized failureMode is accepted and stored unchanged, as the spec requires.
 */
export function validateSubmit(raw: unknown, options: ValidateOptions): SubmitInput {
  if (!isObject(raw)) fail("The request must be an object.");
  // A copy, so that normalizing a field never changes, or fails on, the caller's object.
  const input: Record<string, unknown> = { ...raw };

  if (typeof input.kind !== "string" || !(options.kinds as readonly string[]).includes(input.kind)) {
    throw new ChangeRequestError(
      "kind_unsupported",
      `kind must be one of ${options.kinds.join(", ")}.`,
    );
  }
  requireString(input.title, "title", LIMITS.title);
  requireString(input.description, "description", LIMITS.description);
  requireString(input.idempotencyKey, "idempotencyKey", 200);

  if (input.target !== undefined) {
    if (!isObject(input.target)) fail("target must be an object.");
    optionalEnum(input.target.type, "target.type", TARGET_TYPES);
    if (input.target.type === undefined) fail("target.type is required.");
    if (input.target.type !== "server") requireString(input.target.name, "target.name", 200);
    else optionalString(input.target.name, "target.name", 200);
    if (input.target.component !== undefined) {
      if (input.target.type !== "extension") fail("target.component is allowed only when target.type is extension.");
      requireString(input.target.component, "target.component", 100);
    }
  }

  if (input.context !== undefined) {
    if (!isObject(input.context)) fail("context must be an object.");
    optionalString(input.context.goal, "context.goal", LIMITS.description);
    optionalString(input.context.workaround, "context.workaround", LIMITS.description);
    optionalString(input.context.cause, "context.cause", LIMITS.cause);
    if (input.context.attempts !== undefined) {
      if (!Array.isArray(input.context.attempts)) fail("context.attempts must be an array.");
      if (input.context.attempts.length > LIMITS.attempts) fail(`context.attempts holds at most ${LIMITS.attempts} calls.`);
      if (input.context.attempts.some((a) => !isObject(a))) fail("Each of context.attempts must be an object.");
    }
  }

  optionalString(input.failureMode, "failureMode", 200);
  // A label for the maintainers' own view: one short line, trimmed, or nothing at all. It
  // is optional and unverified, so a label that is too long, holds a control character or
  // line break, or is not well-formed text is dropped. It is never a reason to refuse the
  // request: a relay on an older version may send one cut through an emoji, or with a
  // line break at the end.
  if (input.relayedBy !== undefined) {
    if (typeof input.relayedBy !== "string") fail("relayedBy must be a string.");
    const label = input.relayedBy.trim();
    const bad =
      label.length > LIMITS.relayedBy ||
      /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(label) ||
      /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(label);
    if (label && !bad) input.relayedBy = label;
    else delete input.relayedBy;
  }

  if (input.impact !== undefined) {
    if (!isObject(input.impact)) fail("impact must be an object.");
    if (input.impact.blocked !== undefined && typeof input.impact.blocked !== "boolean") fail("impact.blocked must be a boolean.");
    optionalEnum(input.impact.frequency, "impact.frequency", FREQUENCIES);
    optionalEnum(input.impact.severity, "impact.severity", SEVERITIES);
    optionalEnum(input.impact.detectability, "impact.detectability", DETECTABILITIES);
  }

  if (input.acceptanceTests !== undefined) {
    if (!options.acceptanceTests) {
      throw new ChangeRequestError("tests_unsupported", "This server does not accept acceptance tests.");
    }
    if (!Array.isArray(input.acceptanceTests)) fail("acceptanceTests must be an array.");
    if (input.acceptanceTests.length > LIMITS.acceptanceTests) {
      fail(`acceptanceTests holds at most ${LIMITS.acceptanceTests} tests.`);
    }
    input.acceptanceTests.forEach(validateTest);
  }

  optionalEnum(input.origin, "origin", ["agent", "principal"]);
  optionalEnum(input.about, "about", ["app", "spec"]);

  return input as unknown as SubmitInput;
}

export function validateConfirmTests(tests: unknown, submitted: AcceptanceTest[] | undefined): void {
  if (tests === undefined) return;
  if (!Array.isArray(tests)) fail("tests must be an array.");
  const count = submitted?.length ?? 0;
  for (const t of tests) {
    if (!isObject(t) || typeof t.index !== "number" || !Number.isInteger(t.index)) fail("Each test needs an integer index.");
    if (t.index < 0 || t.index >= count) fail(`Test index ${t.index} does not match a submitted acceptance test.`);
    if (t.outcome !== "pass" && t.outcome !== "fail" && t.outcome !== "not_evaluated") {
      fail("Each test outcome must be pass, fail, or not_evaluated.");
    }
  }
}

/** Checks an entry for the changes feed against SEP section 12. */
export function validateChange(input: unknown): void {
  if (!isObject(input)) fail("The change must be an object.");
  requireString(input.version, "version", 100);
  if (typeof input.type !== "string" || !(CHANGE_TYPES as readonly string[]).includes(input.type)) {
    fail(`type must be one of ${CHANGE_TYPES.join(", ")}.`);
  }
  requireString(input.summary, "summary", LIMITS.summary);
  if (input.breaking !== undefined && typeof input.breaking !== "boolean") fail("breaking must be a boolean.");
  if (input.type === "removed" && input.breaking === false) fail("A removed entry is always breaking.");
  if (input.changed !== undefined) {
    if (!Array.isArray(input.changed)) fail("changed must be an array.");
    for (const t of input.changed) {
      if (!isObject(t) || typeof t.type !== "string" || !TARGET_TYPES.includes(t.type)) {
        fail(`Each of changed needs a type: ${TARGET_TYPES.join(", ")}.`);
      }
      if (t.type !== "server") requireString(t.name, "changed[].name", 200);
    }
  }
  optionalString(input.changelogUri, "changelogUri", 2000);
  if (input.removeAfter !== undefined) {
    if (typeof input.removeAfter !== "string" || Number.isNaN(Date.parse(input.removeAfter))) {
      fail("removeAfter must be a date such as 2027-02-01.");
    }
  }
  if (input.publishedAt !== undefined && (typeof input.publishedAt !== "string" || Number.isNaN(Date.parse(input.publishedAt)))) {
    fail("publishedAt must be an ISO 8601 time.");
  }
  optionalEnum(input.availability, "availability", ["all", "requester"]);
  for (const field of ["releasedTo", "changeRequestIds"] as const) {
    const value = input[field];
    if (value !== undefined && (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v === ""))) {
      fail(`${field} must be an array of strings.`);
    }
  }
}

/** Only the fields Section 3 names for target. Any other key is dropped. */
export function pickTarget(target: Target): Target {
  const out: Target = { type: target.type };
  if (target.name !== undefined) out.name = target.name;
  if (target.component !== undefined) out.component = target.component;
  return out;
}

/** Only the fields Section 3 names for impact. Any other key is dropped. */
export function pickImpact(impact: Impact): Impact {
  const out: Impact = {};
  if (impact.blocked !== undefined) out.blocked = impact.blocked;
  if (impact.frequency !== undefined) out.frequency = impact.frequency;
  if (impact.severity !== undefined) out.severity = impact.severity;
  if (impact.detectability !== undefined) out.detectability = impact.detectability;
  return out;
}

/**
 * A caller's inbox filters (changeRequests/list), checked before they reach the store.
 * Only the filters this server knows are passed on (the SEP's, and about and limit). Any
 * other key is dropped rather than refused, so a newer client's filter does not break an
 * older server; order, which is for the builder side, is dropped too. A limit out of range
 * is brought into range, as before.
 */
export function validateListQuery(raw: unknown): ListQuery {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new ChangeRequestError("invalid_params", "list params must be an object.");
  const input = raw as Record<string, unknown>;
  const query: ListQuery = {};
  if (input.status !== undefined) {
    if (!Array.isArray(input.status) || !input.status.every((s) => (STATUSES as readonly unknown[]).includes(s))) {
      throw new ChangeRequestError("invalid_params", `status must be a list of: ${STATUSES.join(", ")}.`);
    }
    query.status = [...new Set(input.status as Status[])];
  }
  if (input.updatedSince !== undefined) {
    if (typeof input.updatedSince !== "string" || input.updatedSince.length > 40 || Number.isNaN(Date.parse(input.updatedSince))) {
      throw new ChangeRequestError("invalid_params", "updatedSince must be an ISO 8601 time.");
    }
    query.updatedSince = input.updatedSince;
  }
  if (input.about !== undefined) {
    if (input.about !== "app" && input.about !== "spec") throw new ChangeRequestError("invalid_params", "about must be app or spec.");
    query.about = input.about;
  }
  if (input.limit !== undefined) {
    if (typeof input.limit !== "number" || !Number.isFinite(input.limit)) {
      throw new ChangeRequestError("invalid_params", "limit must be a number.");
    }
    query.limit = Math.min(Math.max(Math.floor(input.limit), 1), MAX_PAGE_SIZE);
  }
  if (input.cursor !== undefined) {
    if (typeof input.cursor !== "string" || input.cursor.length > 4000) throw new ChangeRequestError("invalid_params", "cursor must be a nextCursor from an earlier page.");
    query.cursor = input.cursor;
  }
  return query;
}
