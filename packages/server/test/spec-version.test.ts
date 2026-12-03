import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { specRevisionLine } from "../src/notice.js";
import { SPEC_VERSION } from "../src/types.js";
import { makeService } from "./helpers.js";

const root = new URL("../../../", import.meta.url);
const revisions = JSON.parse(readFileSync(new URL("spec-revisions.json", root), "utf8")) as {
  revisions: { version: string; type: string; summary: string; breaking?: boolean }[];
};

describe("the revision line for a maintainers' endpoint", () => {
  it("names the revision and the feed tool, and nothing else", () => {
    expect(specRevisionLine()).toBe(
      `This endpoint is at revision ${SPEC_VERSION} of the Agent Change Requests extension. If you implement an older revision, call whats_new with sinceVersion set to yours to see what changed.`,
    );
    expect(specRevisionLine({ extensionName: "Example Extension", revision: "1.2", feedToolName: "changes" })).toContain("revision 1.2 of Example Extension");
  });
});

describe("the spec revision", () => {
  it("is the same in the package, the revisions list and the SEP's preamble", () => {
    expect(revisions.revisions[0]!.version).toBe(SPEC_VERSION);
    const sep = readFileSync(new URL("SEP-0000-agent-change-requests.md", root), "utf8");
    expect(sep).toContain(`| Revision | ${SPEC_VERSION} `);
  });

  it("lists revisions in the shape of changes feed entries, so an endpoint can publish them as is", async () => {
    const { service } = makeService({ currentVersion: SPEC_VERSION });
    for (const entry of [...revisions.revisions].reverse()) await service.publishChange(entry as never);
    const page = await service.changes(null, {});
    expect(page.currentVersion).toBe(SPEC_VERSION);
    expect(page.changes).toHaveLength(revisions.revisions.length);
    expect(page.changes.some((c) => c.breaking)).toBe(true);
  });
});
