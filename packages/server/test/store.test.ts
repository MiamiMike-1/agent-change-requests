import { describe, expect, it } from "vitest";
import { MemoryStore, decodeListCursor } from "../src/store.js";
import { runFeedStoreConformance, runStoreConformance } from "../src/testing/conformance.js";

runStoreConformance({ describe, it }, () => new MemoryStore());
runFeedStoreConformance({ describe, it }, () => new MemoryStore());

describe("list cursors", () => {
  it("starts over on a cursor whose time a Date cannot hold, instead of failing in the store", () => {
    const forged = Buffer.from(JSON.stringify({ k: "u", t: 1e300, i: "x" }), "utf8").toString("base64url");
    expect(decodeListCursor(forged, "updated")).toBeUndefined();
    expect(decodeListCursor(Buffer.from(JSON.stringify({ o: 50 })).toString("base64url"), "updated")).toBeUndefined();
  });
});
