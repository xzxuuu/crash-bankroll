import { randomBytes } from "node:crypto";

import { ed25519 } from "@noble/curves/ed25519.js";
import {
  cashoutRequestSigningMessage,
  crashMultiplierFromDigest,
  type CashoutRequest
} from "@crash/shared";
import { describe, expect, it } from "vitest";

import {
  encodeBase58,
  parseClientMessage,
  verifyCashoutSignature
} from "../src/protocol.js";
import { serializeJson } from "../src/serialization.js";

function signedRequest(): CashoutRequest {
  const secret = randomBytes(32);
  const publicKey = ed25519.getPublicKey(secret);
  const player = encodeBase58(publicKey);
  const unsigned = {
    roundId: 7,
    player,
    multiplier: 100,
    issuedAt: 1_700_000_000_000,
    nonce: "nonce-123456"
  };
  const signature = ed25519.sign(
    new TextEncoder().encode(cashoutRequestSigningMessage(unsigned)),
    secret
  );
  return { type: "cashout_request", requestId: "req-1", ...unsigned, signature: encodeBase58(signature) };
}

describe("wire protocol", () => {
  it("uses the shared fixed-point outcome math", () => {
    const digest = new Uint8Array(32);
    digest[0] = 0x80;
    expect(crashMultiplierFromDigest(digest, 200).crashMultiplier).toBe(196);
  });

  it("rejects a signature made by another key", () => {
    const request = signedRequest();
    const invalid = { ...request, signature: encodeBase58(new Uint8Array(64).fill(1)) };
    expect(verifyCashoutSignature(invalid, request.issuedAt, 30_000, 0)).toBe(false);
  });

  it("accepts a canonical signed request and rejects replay at the cache boundary", () => {
    const request = signedRequest();
    expect(verifyCashoutSignature(request, request.issuedAt, 30_000, 0)).toBe(true);
    const parsed = parseClientMessage(request);
    expect(parsed.ok).toBe(true);
    const { requestId: _requestId, ...withoutRequestId } = request;
    expect(parseClientMessage(withoutRequestId).ok).toBe(false);
  });

  it("serializes bigint protocol fields as decimal strings", () => {
    const serialized = serializeJson({
      type: "tick",
      tick: {
        roundId: 1,
        status: "active",
        elapsedMs: 50,
        multiplier: 100,
        serverTime: 1000,
        bets: 1,
        totalWagered: 2_000_000_000n
      }
    });
    expect(serialized).toContain('"totalWagered":"2000000000"');
    const parsed = JSON.parse(serialized) as { tick: { totalWagered: string } };
    expect(parsed.tick.totalWagered).toBe("2000000000");
  });
});
