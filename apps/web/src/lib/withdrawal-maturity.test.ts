import { describe, expect, it } from "vitest";

import { withdrawalMaturity } from "./withdrawal-maturity.js";

describe("withdrawalMaturity", () => {
  it("reports a matured request as claimable", () => {
    expect(withdrawalMaturity(1_000, 1_000)).toEqual({ claimable: true, label: "Claimable now" });
    expect(withdrawalMaturity(1_000, 9_999)).toEqual({ claimable: true, label: "Claimable now" });
  });

  it("never reports a negative countdown", () => {
    expect(withdrawalMaturity(500, 1_000).claimable).toBe(true);
  });

  it("counts down in days, hours and minutes", () => {
    expect(withdrawalMaturity(90_061, 1).label).toBe("Claimable in 1d 1h 1m");
    expect(withdrawalMaturity(3_661, 1).label).toBe("Claimable in 1h 1m");
    expect(withdrawalMaturity(119, 1).label).toBe("Claimable in 1m");
    expect(withdrawalMaturity(60, 1).label).toBe("Claimable in 0m");
  });
});
