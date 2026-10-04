export const MULTIPLIER_SCALE = 100n;
export const BPS_SCALE = 10_000n;
export const ONE_X = 100;
export const MAX_MULTIPLIER = 4_294_967_295;
export const UINT64_SCALE = 1n << 64n;
export const INSTANT_CRASH_BPS = 100;
export const CURVE_GROWTH_RATE = 0.06;
export const HOUSE_EDGE_MIN_BPS = 1;
export const HOUSE_EDGE_MAX_BPS = 2_000;
export const LP_DECIMALS = 9;

export interface CrashDerivationInput {
  readonly serverSeed: Uint8Array;
  readonly clientSeed: Uint8Array;
  readonly roundId: bigint | number;
  readonly houseEdgeBps: number;
  readonly instantCrashBps?: number;
  readonly maxMultiplier?: number;
}

export interface CrashDerivation {
  readonly digest: Uint8Array;
  readonly randomFraction: bigint;
  readonly crashMultiplier: number;
  readonly instantCrash: boolean;
}

function assertByteLength(value: Uint8Array, expected: number, name: string): void {
  if (value.length !== expected) {
    throw new Error(`${name} must contain ${expected} bytes`);
  }
}

function assertBps(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > Number(BPS_SCALE)) {
    throw new Error(`${name} must be an integer between 0 and 10000`);
  }
}

export function randomSeed(size = 32): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(size));
}

export async function sha256(value: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(
    await crypto.subtle.digest("SHA-256", toArrayBuffer(value))
  );
}

export async function hmacSha256(
  key: Uint8Array,
  value: Uint8Array
): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(key),
    { hash: "SHA-256", name: "HMAC" },
    false,
    ["sign"]
  );
  return new Uint8Array(
    await crypto.subtle.sign("HMAC", cryptoKey, toArrayBuffer(value))
  );
}

export function outcomeMessage(
  roundId: bigint | number,
  clientSeed: Uint8Array
): Uint8Array {
  assertByteLength(clientSeed, 32, "clientSeed");
  const prefix = new TextEncoder().encode("sol-crash:outcome:v1");
  const round = new Uint8Array(8);
  new DataView(round.buffer).setBigUint64(0, BigInt(roundId), true);
  const output = new Uint8Array(prefix.length + 8 + clientSeed.length);
  output.set(prefix, 0);
  output.set(round, prefix.length);
  output.set(clientSeed, prefix.length + 8);
  return output;
}

export async function outcomeDigest(
  serverSeed: Uint8Array,
  clientSeed: Uint8Array,
  roundId: bigint | number
): Promise<Uint8Array> {
  assertByteLength(serverSeed, 32, "serverSeed");
  return hmacSha256(serverSeed, outcomeMessage(roundId, clientSeed));
}

export function crashMultiplierFromDigest(
  digest: Uint8Array,
  houseEdgeBps: number,
  instantCrashBps = INSTANT_CRASH_BPS,
  maxMultiplier = MAX_MULTIPLIER
): CrashDerivation {
  assertByteLength(digest, 32, "digest");
  assertBps(houseEdgeBps, "houseEdgeBps");
  assertBps(instantCrashBps, "instantCrashBps");
  // The house edge is not any bps value, it is the range the protocol accepts, and the program
  // refuses anything outside it. Checking only that it is a plausible bps value let an edge of 0
  // or 5000 through and computed a crash point from it, which the client would then show a player
  // as the outcome and the program would refuse. The two implementations used to disagree here:
  // the program and the Rust maths raised, this returned a number.
  if (houseEdgeBps < HOUSE_EDGE_MIN_BPS || houseEdgeBps > HOUSE_EDGE_MAX_BPS) {
    throw new Error(
      `houseEdgeBps must be between ${HOUSE_EDGE_MIN_BPS} and ${HOUSE_EDGE_MAX_BPS}`
    );
  }

  if (!Number.isSafeInteger(maxMultiplier) || maxMultiplier < ONE_X) {
    throw new Error("maxMultiplier must be an integer of at least 100");
  }

  const view = new DataView(
    digest.buffer,
    digest.byteOffset,
    digest.byteLength
  );
  const randomFraction = view.getBigUint64(0, false);
  const instantCrash =
    randomFraction * BigInt(instantCrashBps) < UINT64_SCALE;

  if (instantCrash) {
    return {
      digest,
      randomFraction,
      crashMultiplier: ONE_X,
      instantCrash: true,
    };
  }

  const numerator =
    MULTIPLIER_SCALE *
    (BPS_SCALE - BigInt(houseEdgeBps)) *
    UINT64_SCALE;
  const denominator =
    BPS_SCALE * (UINT64_SCALE - randomFraction);
  const rawMultiplier = numerator / denominator;
  const cappedMultiplier =
    rawMultiplier > BigInt(maxMultiplier)
      ? BigInt(maxMultiplier)
      : rawMultiplier;
  const crashMultiplier = Number(cappedMultiplier);

  return {
    digest,
    randomFraction,
    crashMultiplier: Math.max(ONE_X, crashMultiplier),
    instantCrash: false,
  };
}

export async function deriveCrash(
  input: CrashDerivationInput
): Promise<CrashDerivation> {
  const digest = await outcomeDigest(
    input.serverSeed,
    input.clientSeed,
    input.roundId
  );
  return crashMultiplierFromDigest(
    digest,
    input.houseEdgeBps,
    input.instantCrashBps,
    input.maxMultiplier
  );
}

export async function seedCommitment(serverSeed: Uint8Array): Promise<Uint8Array> {
  assertByteLength(serverSeed, 32, "serverSeed");
  return sha256(serverSeed);
}

export function curveMultiplier(elapsedMs: number): number {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
    throw new Error("elapsedMs must be a non-negative finite number");
  }
  const multiplier = Math.exp(
    CURVE_GROWTH_RATE * (elapsedMs / 1_000)
  );
  return Math.min(MAX_MULTIPLIER, ONE_X * multiplier);
}

// Mirrors the program's tick_multiplier_upper_bound, which truncates to an integer
// and then allows one more. Comparing a raw curve value against an integer target
// is off by one at the boundary, which would strand a payout that is exactly due.
export function tickMultiplierUpperBound(elapsedMs: number): number {
  const curve = curveMultiplier(elapsedMs);
  if (!Number.isFinite(curve) || curve >= MAX_MULTIPLIER) {
    return MAX_MULTIPLIER;
  }
  return Math.min(MAX_MULTIPLIER, Math.trunc(curve) + 1);
}

export function crashTimeMs(crashMultiplier: number): number {
  if (!Number.isFinite(crashMultiplier) || crashMultiplier < ONE_X) {
    throw new Error("crashMultiplier must be at least 1x");
  }
  return (Math.log(crashMultiplier / ONE_X) / CURVE_GROWTH_RATE) * 1_000;
}

export function payoutLamports(
  amountLamports: bigint,
  multiplier: number
): bigint {
  if (amountLamports < 0n) {
    throw new Error("amountLamports cannot be negative");
  }
  if (
    !Number.isSafeInteger(multiplier) ||
    multiplier < ONE_X ||
    multiplier > MAX_MULTIPLIER
  ) {
    throw new Error("multiplier must be an integer from 100 through 4294967295");
  }
  return (amountLamports * BigInt(multiplier)) / MULTIPLIER_SCALE;
}

export function profitLamports(
  amountLamports: bigint,
  multiplier: number
): bigint {
  return payoutLamports(amountLamports, multiplier) - amountLamports;
}

export function mintAmountForDeposit(
  depositLamports: bigint,
  bankrollLamports: bigint,
  lpSupply: bigint
): bigint {
  if (
    depositLamports < 0n ||
    bankrollLamports < 0n ||
    lpSupply < 0n
  ) {
    throw new Error("Vault values cannot be negative");
  }
  if (lpSupply === 0n || bankrollLamports === 0n) {
    return depositLamports;
  }
  return (depositLamports * lpSupply) / bankrollLamports;
}

export function withdrawalAmount(
  lpAmount: bigint,
  bankrollLamports: bigint,
  lpSupply: bigint
): bigint {
  if (lpAmount < 0n || bankrollLamports < 0n || lpSupply < 0n) {
    throw new Error("Vault values cannot be negative");
  }
  if (lpSupply === 0n) {
    return 0n;
  }
  return (lpAmount * bankrollLamports) / lpSupply;
}

function toArrayBuffer(value: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(value.byteLength);
  copy.set(value);
  return copy.buffer;
}
