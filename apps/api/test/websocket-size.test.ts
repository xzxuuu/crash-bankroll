import { describe, expect, it } from "vitest";

import { fitsMessageBudget } from "../src/websocket.js";

describe("websocket message size limit", () => {
  it("counts bytes rather than characters", () => {
    // Three bytes per character, which is the worst case there is: one UTF-16 unit per
    // character, three bytes on the wire. Counting characters let two thirds of such a payload
    // through, so a client triples its load by writing in any language that is not Latin, and
    // the limit that exists to bound memory bound nothing. Only bytes are what a socket costs.
    const cjk = `{"type":"ping","pad":"${"中".repeat(30000)}"}`;
    expect(cjk.length).toBeLessThan(64 * 1024);
    expect(Buffer.byteLength(cjk, "utf8")).toBeGreaterThan(64 * 1024);
    expect(fitsMessageBudget(cjk)).toBe(false);

    // And an emoji, where a character is two units but still four bytes, is refused too.
    expect(fitsMessageBudget(`"${"😀".repeat(20000)}"`)).toBe(false);
  });

  it("accepts ordinary payloads at the limit and rejects the rest", () => {
    const limit = 64 * 1024;
    expect(fitsMessageBudget(JSON.stringify({ type: "ping", padding: "a".repeat(limit - 32) }))).toBe(
      true
    );
    expect(fitsMessageBudget("a".repeat(limit + 1))).toBe(false);
  });

  it("treats an oversized message as untrusted, before any parsing", () => {
    // The point of the limit is that a huge body never reaches JSON.parse, which is where a
    // flood turns into work the engine has to do for a client that will never get a reply.
    const bomb = `{"type":"subscribe","junk":"${"a".repeat(4 * 1024 * 1024)}"}`;
    expect(fitsMessageBudget(bomb)).toBe(false);
  });
});