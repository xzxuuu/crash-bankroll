import { concatBytes, uint32Le, uint64Le } from "./bytes.js";
import { MAX_MULTIPLIER } from "./math.js";

const OUTCOME_DOMAIN = new TextEncoder().encode(
  "sol-crash:tick-proof:v1"
);

export function tickProofMessage(input: {
  readonly programId: Uint8Array;
  readonly housePool: Uint8Array;
  readonly roundId: bigint | number;
  readonly player: Uint8Array;
  readonly cashoutMultiplier: number;
  readonly elapsedMs: bigint | number;
}): Uint8Array {
  for (const [value, name] of [
    [input.programId, "programId"],
    [input.housePool, "housePool"],
    [input.player, "player"],
  ] as const) {
    if (value.length !== 32) {
      throw new Error(`${name} must contain 32 bytes`);
    }
  }

  if (
    !Number.isSafeInteger(input.cashoutMultiplier) ||
    input.cashoutMultiplier < 100 ||
    input.cashoutMultiplier > MAX_MULTIPLIER
  ) {
    throw new Error("cashoutMultiplier must fit the unsigned hundredths range");
  }

  return concatBytes(
    OUTCOME_DOMAIN,
    input.programId,
    input.housePool,
    uint64Le(input.roundId),
    input.player,
    uint32Le(input.cashoutMultiplier),
    uint64Le(input.elapsedMs)
  );
}

export function cashoutRequestSigningMessage(input: {
  readonly roundId: bigint | number;
  readonly player: string;
  readonly multiplier: number;
  readonly issuedAt: number;
  readonly nonce: string;
}): string {
  if (!Number.isSafeInteger(input.issuedAt) || input.issuedAt < 0) {
    throw new Error("issuedAt must be a non-negative integer");
  }
  if (
    !Number.isSafeInteger(input.multiplier) ||
    input.multiplier < 100
  ) {
    throw new Error("multiplier must be an integer of at least 100");
  }

  return [
    "solana-crash:cashout-request:v1",
    `round:${input.roundId}`,
    `player:${input.player}`,
    `multiplier:${input.multiplier}`,
    `issuedAt:${input.issuedAt}`,
    `nonce:${input.nonce}`,
  ].join("\n");
}
