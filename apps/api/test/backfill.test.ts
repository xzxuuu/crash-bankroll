import { describe, expect, it } from "vitest";

import {
  scanBackfillPages,
  scanIncrementally,
  type BackfillPage,
  type BetScanCursor
} from "../src/backfill.js";

const page = (entries: readonly [string, number][], lastSignature?: string): BackfillPage => ({
  signatures: entries.map(([signature, slot]) => ({ signature, slot, err: null })),
  ...(lastSignature === undefined ? {} : { lastSignature })
});

describe("backfill paging", () => {
  it("walks pages until the round start slot is passed", async () => {
    const pages: Record<string, BackfillPage> = {
      s2: page([["s1", 20], ["s0", 10]], "s0")
    };
    const seen: string[] = [];
    const result = await scanBackfillPages({
      startSlot: 20,
      limit: 100,
      pageSize: 2,
      maxPages: 10,
      fetchPage: async (before) =>
        before === undefined ? page([["s3", 30], ["s2", 25]], "s2") : pages[before]!,
      keep: (_signature, _slot, failed) => !failed,
      collect: async (signature) => {
        seen.push(signature);
        return signature;
      }
    });
    expect(seen).toEqual(["s3", "s2", "s1"]);
    expect(result.stoppedBy).toBe("round-start");
    expect(result.pages).toBe(2);
    expect(result.truncated).toBe(false);
  });

  it("stops at the signature limit and reports truncation", async () => {
    const result = await scanBackfillPages({
      limit: 3,
      pageSize: 2,
      maxPages: 10,
      fetchPage: async (_before) =>
        _before === undefined
          ? page([["a", 9], ["b", 8]], "b")
          : page([["c", 7], ["d", 6]], "d"),
      keep: () => true,
      collect: async (signature) => signature
    });
    expect(result.items).toEqual(["a", "b", "c"]);
    expect(result.scanned).toBe(3);
    expect(result.truncated).toBe(true);
    expect(result.stoppedBy).toBe("limit");
  });

  it("stops at the page ceiling without claiming the scan is complete", async () => {
    let served = 0;
    const result = await scanBackfillPages({
      limit: 1_000,
      pageSize: 2,
      maxPages: 2,
      fetchPage: async () => {
        served += 1;
        return page([[`p${served}-a`, 100 - served], [`p${served}-b`, 99 - served]], `p${served}-b`);
      },
      keep: () => true,
      collect: async (signature) => signature
    });
    expect(served).toBe(2);
    expect(result.pages).toBe(2);
    expect(result.items).toHaveLength(4);
  });

  it("treats an empty page as an exhausted history", async () => {
    const result = await scanBackfillPages({
      limit: 100,
      pageSize: 10,
      maxPages: 5,
      fetchPage: async () => page([]),
      keep: () => true,
      collect: async (signature) => signature
    });
    expect(result.items).toEqual([]);
    expect(result.stoppedBy).toBe("exhausted");
  });

  it("terminates when a page repeats its cursor", async () => {
    let fetches = 0;
    const result = await scanBackfillPages({
      limit: 100,
      pageSize: 2,
      maxPages: 5,
      fetchPage: async () => {
        fetches += 1;
        return page([["same", 5]], "same");
      },
      keep: () => true,
      collect: async (signature) => signature
    });
    expect(fetches).toBe(2);
    expect(result.stoppedBy).toBe("exhausted");
  });

  it("skips failed transactions before decoding them", async () => {
    const collected: string[] = [];
    const result = await scanBackfillPages({
      limit: 10,
      pageSize: 2,
      maxPages: 2,
      fetchPage: async (before) =>
        before === undefined
          ? {
              signatures: [
                { signature: "ok", slot: 5, err: null },
                { signature: "bad", slot: 4, err: { failure: "boom" } }
              ],
              lastSignature: "bad"
            }
          : page([]),
      keep: (_signature, _slot, failed) => !failed,
      collect: async (signature) => {
        collected.push(signature);
        return signature;
      }
    });
    expect(collected).toEqual(["ok"]);
    expect(result.scanned).toBe(2);
  });

  it("rejects non-positive limits", async () => {
    await expect(
      scanBackfillPages({
        limit: 0,
        pageSize: 1,
        maxPages: 1,
        fetchPage: async () => page([]),
        keep: () => true,
        collect: async (signature) => signature
      })
    ).rejects.toThrow(RangeError);
  });
});

describe("incremental bet event scanning", () => {
  const entry = (signature: string, slot: number, failed = false) => ({
    signature,
    slot,
    err: failed ? { failed: true } : null
  });

  it("collects only entries newer than the cursor on later passes", async () => {
    const history = [
      entry("sig-5", 5),
      entry("sig-4", 4),
      entry("sig-3", 3),
      entry("sig-2", 2)
    ];
    const collected: string[] = [];
    const run = async (cursor?: BetScanCursor) => {
      let index = 0;
      return scanIncrementally<string>({
        ...(cursor === undefined ? {} : { cursor }),
        pageSize: 2,
        limit: 10,
        maxPages: 5,
        fetchPage: async () => {
          const page = history.slice(index, index + 2);
          index += 2;
          return {
            signatures: page,
            ...(page.at(-1) === undefined ? {} : { lastSignature: page.at(-1)!.signature })
          };
        },
        collect: async (signature) => {
          collected.push(signature);
          return signature;
        }
      });
    };

    const first = await run();
    expect(first.items).toEqual(["sig-5", "sig-4", "sig-3", "sig-2"]);

    const second = await run(first.cursor);
    expect(second.items).toEqual([]);
    expect(collected).toEqual(["sig-5", "sig-4", "sig-3", "sig-2"]);

    history.unshift(entry("sig-7", 7), entry("sig-6", 6));
    const third = await run(second.cursor);
    expect(third.items).toEqual(["sig-7", "sig-6"]);
    expect(third.cursor.lastProcessedSignature).toBe("sig-7");
  });

  it("advances the cursor past failed transactions without collecting them", async () => {
    const history = [entry("sig-9", 9, true), entry("sig-8", 8)];
    const result = await scanIncrementally<string>({
      pageSize: 5,
      limit: 10,
      maxPages: 2,
      fetchPage: async () => ({ signatures: history }),
      collect: async (signature) => signature
    });
    expect(result.items).toEqual(["sig-8"]);
    expect(result.cursor.lastProcessedSignature).toBe("sig-9");
  });

  it("skips history older than the round start when seeded with a cursor", async () => {
    const history = [entry("sig-30", 30), entry("sig-20", 20), entry("sig-10", 10)];
    const result = await scanIncrementally<string>({
      cursor: { lastProcessedSlot: 19 },
      pageSize: 5,
      limit: 10,
      maxPages: 2,
      fetchPage: async () => ({ signatures: history }),
      collect: async (signature) => signature
    });
    expect(result.items).toEqual(["sig-30", "sig-20"]);
  });
});
