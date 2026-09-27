import {
  bytesToHex,
  deriveCrash,
  hexToBytes,
  seedCommitment,
  type CrashDerivation
} from "@crash/shared";

export interface VerificationInput {
  readonly serverSeedHex: string;
  readonly clientSeedHex: string;
  readonly roundId: string;
  readonly houseEdgeBps: number;
  readonly expectedCommitmentHex?: string;
  readonly expectedClientCommitmentHex?: string;
}

export interface VerificationResult {
  readonly serverSeedHex: string;
  readonly clientSeedHex: string;
  readonly roundId: number;
  readonly houseEdgeBps: number;
  readonly commitmentHex: string;
  readonly clientCommitmentHex: string;
  readonly digestHex: string;
  readonly randomFractionHex: string;
  readonly randomX: string;
  readonly crashMultiplier: number;
  readonly instantCrash: boolean;
  readonly commitmentMatches: boolean | null;
  readonly clientCommitmentMatches: boolean | null;
  readonly derivation: CrashDerivation;
}

function assertHexBytes(value: string, name: string): Uint8Array {
  if (!/^[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(`${name} must be exactly 32 bytes of hexadecimal`);
  }
  return hexToBytes(value);
}

function formatRandomX(fraction: bigint): string {
  const denominator = 1n << 64n;
  const decimal = (fraction * 1_000_000_000_000_000_000n) / denominator;
  return `0.${decimal.toString().padStart(18, "0")}`;
}

export async function verifyCrash(input: VerificationInput): Promise<VerificationResult> {
  const serverSeed = assertHexBytes(input.serverSeedHex, "serverSeed");
  const clientSeed = assertHexBytes(input.clientSeedHex, "clientSeed");
  if (!/^\d+$/.test(input.roundId.trim())) {
    throw new Error("roundId must be a non-negative integer");
  }
  const roundId = BigInt(input.roundId.trim());
  if (roundId > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("roundId must fit in a safe JavaScript integer");
  }
  if (!Number.isSafeInteger(input.houseEdgeBps) || input.houseEdgeBps < 1 || input.houseEdgeBps > 2_000) {
    throw new Error("houseEdgeBps must be an integer from 1 to 2000");
  }
  let expectedCommitment: Uint8Array | undefined;
  if (input.expectedCommitmentHex !== undefined && input.expectedCommitmentHex.trim() !== "") {
    expectedCommitment = assertHexBytes(input.expectedCommitmentHex.trim(), "expectedCommitment");
  }
  let expectedClientCommitment: Uint8Array | undefined;
  if (
    input.expectedClientCommitmentHex !== undefined &&
    input.expectedClientCommitmentHex.trim() !== ""
  ) {
    expectedClientCommitment = assertHexBytes(
      input.expectedClientCommitmentHex.trim(),
      "expectedClientCommitment"
    );
  }

  const commitment = await seedCommitment(serverSeed);
  const clientCommitment = await seedCommitment(clientSeed);
  const derivation = await deriveCrash({
    serverSeed,
    clientSeed,
    roundId,
    houseEdgeBps: input.houseEdgeBps
  });
  const digestHex = bytesToHex(derivation.digest);
  return {
    serverSeedHex: bytesToHex(serverSeed),
    clientSeedHex: bytesToHex(clientSeed),
    roundId: Number(roundId),
    houseEdgeBps: input.houseEdgeBps,
    commitmentHex: bytesToHex(commitment),
    clientCommitmentHex: bytesToHex(clientCommitment),
    digestHex,
    randomFractionHex: digestHex.slice(0, 16),
    randomX: formatRandomX(derivation.randomFraction),
    crashMultiplier: derivation.crashMultiplier,
    instantCrash: derivation.instantCrash,
    commitmentMatches: expectedCommitment === undefined
      ? null
      : bytesToHex(commitment) === bytesToHex(expectedCommitment),
    clientCommitmentMatches: expectedClientCommitment === undefined
      ? null
      : bytesToHex(clientCommitment) === bytesToHex(expectedClientCommitment),
    derivation
  };
}
