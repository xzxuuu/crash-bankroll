import { describe, expect, it } from "vitest";

import {
  AmbiguousConfirmationError,
  SolanaGatewayMethodError,
  SolanaGatewayTransactionError,
  describeCause
} from "../src/solana-gateway.js";

// What an operator reads when a write fails ambiguously. The property that matters is that the
// real reason survives to the surface: the runtime wraps the cause, and a message that stops at
// the wrapper reports every failure as a confirmation timeout. That cost hours once already, when
// a system program refusing a transfer it could not cover came back as "custom program error: 0x1"
// with nothing to say which transfer or which side of the balance.
describe("describeCause", () => {
  it("names an error and its own type", () => {
    expect(describeCause(new RangeError("out of range"))).toBe("RangeError: out of range");
  });

  it("unwraps a chain of causes rather than stopping at the wrapper", () => {
    const root = new Error("Transfer: insufficient lamports 5995915744, need 100000000000");
    const middle = new Error("Transaction simulation failed", { cause: root });
    const top = new Error("SendTransactionError", { cause: middle });
    const described = describeCause(top);
    expect(described).toContain("SendTransactionError");
    expect(described).toContain("Transaction simulation failed");
    // the part that actually answers the question
    expect(described).toContain("insufficient lamports");
    expect(described).toContain("need 100000000000");
  });

  it("passes a plain string through instead of pretending it is an error", () => {
    expect(describeCause("plain reason")).toBe("plain reason");
  });

  it("renders a structured cause, which is how program errors arrive", () => {
    // Anchor errors are objects carrying an errorCode and a stack, not Errors, so a cause
    // handler that only understands Error instances returns nothing useful for every program
    // level failure.
    const described = describeCause({ errorCode: { code: "RoundAlreadyActive", number: 6031 } });
    expect(described).toContain("RoundAlreadyActive");
  });

  it("survives a cause that cannot be serialised", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => describeCause(cyclic)).not.toThrow();
  });
});

describe("AmbiguousConfirmationError", () => {
  it("keeps the underlying reason in the message and as the cause", () => {
    const cause = new Error("insufficient lamports", {
      cause: new Error("Transaction simulation failed")
    });
    const error = new AmbiguousConfirmationError("commitGameRound", cause);
    expect(error.operation).toBe("commitGameRound");
    expect(error.message).toContain("commitGameRound");
    expect(error.message).toContain("insufficient lamports");
    expect(error.message).toContain("Transaction simulation failed");
    // and the real error is still reachable programmatically, not only as text
    expect(error.cause).toBe(cause);
    expect(error.name).toBe("AmbiguousConfirmationError");
  });
});

describe("SolanaGatewayTransactionError", () => {
  it("names the reason, not just the signature", () => {
    // A signature identifies the transaction for someone with an explorer. The reason is what
    // says what to do next, and this error is the one an operator meets when a write actually
    // fails, so leaving it out of the message made it the most expensive text in the file.
    const cause = new Error("Transaction simulation failed", {
      cause: new Error("Transfer: insufficient lamports, need 100000000000")
    });
    const error = new SolanaGatewayTransactionError("5abc", cause);
    expect(error.signature).toBe("5abc");
    expect(error.message).toContain("5abc");
    expect(error.message).toContain("insufficient lamports");
    // still reachable as a property, not only as text
    expect(error.cause).toBe(cause);
    expect(error.name).toBe("SolanaGatewayTransactionError");
  });

  it("does not throw on a cause it cannot describe", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => new SolanaGatewayTransactionError("5abc", cyclic)).not.toThrow();
  });
});

describe("SolanaGatewayMethodError", () => {
  it("names the method that is unavailable", () => {
    const error = new SolanaGatewayMethodError("cashOut");
    expect(error.message).toContain("cashOut");
    expect(error.name).toBe("SolanaGatewayMethodError");
  });
});
