import { describe, expect, it } from "vitest";
import { resolveNamespaceEntry } from "../src/idl-namespace.js";

describe("anchor namespace resolution", () => {
  it("matches camelCase account names used by the anchor client", () => {
    const accounts = { housePool: "camel-account", user_bet: "snake-account" };
    expect(resolveNamespaceEntry(accounts, "housePool")).toBe("camel-account");
    expect(resolveNamespaceEntry(accounts, "house_pool")).toBe("camel-account");
    expect(resolveNamespaceEntry(accounts, "userBet")).toBe("snake-account");
    expect(resolveNamespaceEntry(accounts, "missingAccount")).toBeUndefined();
  });

  it("matches method names across naming conventions", () => {
    const methods = { settleCashout: "camel-method", mark_crashed: "snake-method" };
    expect(resolveNamespaceEntry(methods, "settleCashout")).toBe("camel-method");
    expect(resolveNamespaceEntry(methods, "settle_cashout")).toBe("camel-method");
    expect(resolveNamespaceEntry(methods, "markCrashed")).toBe("snake-method");
    expect(resolveNamespaceEntry(methods, "mark_crashed")).toBe("snake-method");
  });
});
