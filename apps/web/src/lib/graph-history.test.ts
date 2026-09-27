import { describe, expect, it } from "vitest";
import { appendCrashPoint, appendGraphPoint } from "@/lib/graph-history";

describe("crash graph history", () => {
  it("retains ascent points and appends the final crash point", () => {
    let history = appendGraphPoint([], 7, { elapsedMs: 0, multiplier: 100 });
    history = appendGraphPoint(history, 7, { elapsedMs: 50, multiplier: 103 });
    history = appendGraphPoint(history, 7, { elapsedMs: 100, multiplier: 109 });
    history = appendCrashPoint(history, 7, 150, 100);
    expect(history).toHaveLength(4);
    expect(history[0]?.elapsedMs).toBe(0);
    expect(history.at(-1)).toEqual({ roundId: 7, elapsedMs: 150, multiplier: 100 });
  });

  it("clears points when a new round starts", () => {
    const history = appendGraphPoint([{ roundId: 1, elapsedMs: 1, multiplier: 100 }], 2, { elapsedMs: 0, multiplier: 100 });
    expect(history).toEqual([]);
  });
});
