import { describe, expect, it } from "vitest";
import { computeScorecard, computeServerScorecard } from "../src/scorecard.js";
import { sampleRecord } from "../src/testing/conformance.js";

// Two real ledger rows from the task-app test in scorecard.md, so the math matches the scorecard it already publishes.
const repeats = sampleRecord({
  requestId: "crq_seed_04",
  title: "Repeats and alarms through MCP",
  kind: "feature_request",
  status: "shipped",
  version: "1.2.0",
  pickedUp: true,
  stages: {
    requested: "2026-11-18T15:39:00+00:00",
    approved: "2026-11-18T16:12:00+00:00",
    built: "2026-11-19T04:06:57+00:00",
    merged: "2026-11-19T11:55:31+00:00",
    published: "2026-11-19T11:58:00+00:00",
    live: "2026-11-19T11:58:00+00:00",
    adopted: "2026-11-21T17:00:00+00:00",
  },
  approximate: ["approved", "adopted"],
  createdAt: "2026-11-18T15:39:00+00:00",
});

const refresh = sampleRecord({
  requestId: "crq_seed_08",
  idempotencyKey: "k8",
  title: "App refreshes after MCP writes",
  kind: "bug",
  origin: "principal",
  status: "shipped",
  version: "1.2.1",
  pickedUp: true,
  stages: {
    requested: "2026-11-21T09:55:00+00:00",
    approved: "2026-11-21T09:58:00+00:00",
    built: "2026-11-21T10:05:33+00:00",
    merged: "2026-11-21T10:55:01+00:00",
    published: "2026-11-21T11:06:13+00:00",
    live: "2026-11-21T11:06:13+00:00",
  },
  confirmations: [{ outcome: "fail", confirmedAt: "2026-11-21T12:00:00+00:00" }],
  createdAt: "2026-11-21T09:55:00+00:00",
});

const open = sampleRecord({
  requestId: "crq_open",
  idempotencyKey: "k9",
  about: "spec",
  stages: { requested: "2026-11-23T14:41:35+00:00" },
  createdAt: "2026-11-23T14:41:35+00:00",
});

describe("computeScorecard", () => {
  const card = computeScorecard([refresh, open, repeats], [], { timeZone: "America/New_York" });

  it("matches the task-app test's hours for the same rows", () => {
    const [first, second] = card.ledger;
    expect(first?.requestId).toBe("crq_seed_04");
    expect(first?.hoursToLive).toBeCloseTo(20.3167, 3);
    expect(first?.buildHours).toBeCloseTo(11.9158, 3);
    expect(first?.humanHours).toBeCloseTo(8.4008, 3);
    expect(second?.hoursToLive).toBeCloseTo(1.1869, 3);
    expect(second?.humanHours).toBeCloseTo(1.0611, 3);
  });

  it("counts confirmations, adoption, failures, and spec requests", () => {
    const n = card.numbers;
    expect(n.requests).toMatchObject({ total: 3, byOrigin: { agent: 2, principal: 1 }, byAbout: { app: 2, spec: 1 } });
    expect(n.live).toEqual({ shipped: 2, of: 3 });
    expect(n.confirmedFixed).toEqual({ pass: 0, fail: 1, unconfirmed: 1, of: 2 });
    expect(n.adopted).toEqual({ count: 1, of: 2 });
    expect(n.contractFailures).toBe(1);
    expect(n.medianHoursToLive).toBe(10.8);
  });

  it("renders a markdown ledger in the chosen time zone", () => {
    expect(card.markdown).toContain("| 1 | Repeats and alarms through MCP | feature_request, agent | shipped 1.2.0 | Nov 18 | Nov 18~ |");
    expect(card.markdown).toContain("- About the spec: 1");
    expect(card.markdown).toContain("Dates are in America/New_York");
  });

  it("counts gaps by week and how many led to a request within 30 minutes", () => {
    const withGaps = computeScorecard(
      [open],
      [
        { principal: "user_a", target: "list_things", reason: "empty_result", at: "2026-11-23T14:20:00+00:00" },
        { principal: "user_a", target: "list_things", reason: "validation_error", at: "2026-11-23T10:00:00+00:00" },
      ],
    );
    expect(withGaps.numbers.gaps).toEqual({
      total: 2,
      byWeek: { "2026-11-23": { empty_result: 1, validation_error: 1 } },
      followedByRequestWithin30Min: 1,
    });
  });
});

describe("computeServerScorecard", () => {
  const at = "2026-12-01T00:00:00.000Z";
  const shipped = (id: string, principal: string, extra: Partial<Parameters<typeof sampleRecord>[0]> = {}) =>
    sampleRecord({
      requestId: id,
      idempotencyKey: id,
      principal,
      status: "shipped",
      stages: { requested: "2026-11-30T00:00:00.000Z", live: "2026-11-30T10:00:00.000Z" },
      ...extra,
    });

  // a, b and e name no target; d is about a tool; c and f are about an extension, and only c was relayed.
  const BY_TARGET = {
    unspecified: { requests: 3, shipped: 3, relayed: 0, relayedShipped: 0 },
    extension: { requests: 2, shipped: 1, relayed: 1, relayedShipped: 1 },
    tool: { requests: 1, shipped: 1, relayed: 0, relayedShipped: 0 },
  };

  it("counts every requester's confirmation and says who controlled the requester", () => {
    const card = computeServerScorecard(
      [
        shipped("a", "user_a", {
          confirmations: [{ outcome: "pass", confirmedAt: at }],
          stages: { requested: "2026-11-30T00:00:00.000Z", live: "2026-11-30T02:00:00.000Z", adopted: at },
        }),
        shipped("b", "user_b", { confirmations: [{ outcome: "pass", confirmedAt: at }, { outcome: "fail", confirmedAt: at }] }),
        shipped("c", "user_b", { target: { type: "extension", name: "com.example/change-requests", component: "spec" }, upstream: { extension: "com.example/change-requests", ref: "crq_up", forwardedAt: at, scored: true } }),
        shipped("d", "acr:anonymous", { anonymous: true, target: { type: "tool", name: "search" } }),
        shipped("e", "ops_bot", { confirmations: [{ outcome: "pass", confirmedAt: at }] }),
        sampleRecord({ requestId: "f", idempotencyKey: "f", principal: "user_c", status: "received", target: { type: "extension", name: "com.example/other" } }),
      ],
      {
        requesterRelationship: (p) => (p === "ops_bot" ? "operator_controlled" : p === "user_a" ? "independently_controlled" : "unknown"),
        now: () => new Date(at),
      },
    );
    expect(card).toEqual({
      asOf: at,
      requests: 6,
      principals: 5,
      byStatus: { shipped: 5, received: 1 },
      shipped: 5,
      medianHoursToLive: 10,
      confirmations: {
        pass: 2,
        fail: 1,
        unconfirmed: 1,
        ineligible: 1,
        principals: 3,
        byEvidence: { replay: 0, observed: 0, judgment: 0, unspecified: 3 },
        byInitiator: { user: 0, schedule: 0, use: 0, notice: 0, unspecified: 3 },
        byRelationship: {
          operator_controlled: { pass: 1, fail: 0 },
          independently_controlled: { pass: 1, fail: 0 },
          unknown: { pass: 0, fail: 1 },
        },
        unconfirmedDays: { median: 0, oldest: 0 },
      },
      adopted: 1,
      byTarget: BY_TARGET,
      relayed: 1,
      relayedShipped: 1,
    });
  });

  it("counts a request as relayed only when the other place keeps a scorecard", () => {
    const ext = "com.example/change-requests";
    const card = computeServerScorecard([
      // Forwarded to a maintainers' endpoint: counted there too.
      shipped("a", "user_a", { upstream: { extension: ext, ref: "crq_1 crt_x", forwardedAt: at, scored: true } }),
      shipped("b", "user_a", { upstream: { extension: ext, ref: "crq_2 crt_y", forwardedAt: at, scored: true } }),
      // Mirrored to an issue tracker: counted nowhere else.
      shipped("c", "user_a", { upstream: { extension: ext, ref: "example-org/repo#3", forwardedAt: at, scored: false } }),
    ]);
    expect(card.requests).toBe(3);
    expect(card.relayed).toBe(2);
    expect(card.relayedShipped).toBe(2);
  });

  it("leaves the relayed counts out while any link is not yet classified", () => {
    const ext = "com.example/change-requests";
    const card = computeServerScorecard([
      shipped("a", "user_a", { upstream: { extension: ext, ref: "crq_1 crt_x", forwardedAt: at, scored: true } }),
      // A link stored before the server recorded whether the other place counts it.
      shipped("b", "user_a", { upstream: { extension: ext, ref: "crq_2 tkt-0123456789abcdef", forwardedAt: at } }),
    ]);
    expect(card.requests).toBe(2);
    expect(card.relayed).toBeUndefined();
    expect(card.relayedShipped).toBeUndefined();
    for (const entry of Object.values(card.byTarget ?? {})) {
      expect((entry as { relayed?: number }).relayed).toBeUndefined();
      expect((entry as { relayedShipped?: number }).relayedShipped).toBeUndefined();
    }
  });

  it("uses unknown when the server cannot establish the relationship", () => {
    const card = computeServerScorecard([shipped("a", "user_a", { confirmations: [{ outcome: "pass", confirmedAt: at }] })]);
    expect(card.confirmations.byRelationship).toEqual({
      operator_controlled: { pass: 0, fail: 0 },
      independently_controlled: { pass: 0, fail: 0 },
      unknown: { pass: 1, fail: 0 },
    });
  });

  it("reports no median when nothing has gone live", () => {
    expect(computeServerScorecard([]).medianHoursToLive).toBeNull();
  });
});
