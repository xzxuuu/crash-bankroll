export type SolanaCluster = "devnet" | "testnet" | "mainnet-beta";

function normalizePublicEnv(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized === undefined || normalized.length === 0 ? undefined : normalized;
}

function readCluster(value: string | undefined): SolanaCluster | undefined {
  if (value === "mainnet-beta" || value === "testnet" || value === "devnet") {
    return value;
  }
  return undefined;
}

export interface PublicEnvironment {
  readonly apiUrl: string;
  readonly rpcUrl: string | undefined;
  readonly cluster: SolanaCluster | undefined;
  readonly programId: string | undefined;
}

export interface RequiredOnchainEnvironment {
  readonly rpcUrl: string;
  readonly cluster: SolanaCluster;
  readonly programId: string;
}

export const UNCONFIGURED_RPC_URL = "http://127.0.0.1:8899";

export const env: PublicEnvironment = Object.freeze({
  apiUrl: normalizePublicEnv(process.env.NEXT_PUBLIC_API_URL) ?? "http://localhost:8080",
  rpcUrl: normalizePublicEnv(process.env.NEXT_PUBLIC_SOLANA_RPC_URL),
  cluster: readCluster(normalizePublicEnv(process.env.NEXT_PUBLIC_SOLANA_CLUSTER)),
  programId: normalizePublicEnv(process.env.NEXT_PUBLIC_PROGRAM_ID)
});

export const onchainConfiguration = Object.freeze({
  rpcUrlConfigured: env.rpcUrl !== undefined,
  clusterConfigured: env.cluster !== undefined,
  programIdConfigured: env.programId !== undefined,
  message: "On-chain mutations require NEXT_PUBLIC_SOLANA_RPC_URL, NEXT_PUBLIC_SOLANA_CLUSTER, and NEXT_PUBLIC_PROGRAM_ID."
});

export function requireOnchainEnvironment(): RequiredOnchainEnvironment {
  if (env.rpcUrl === undefined || env.cluster === undefined || env.programId === undefined) {
    throw new Error(onchainConfiguration.message);
  }
  return {
    rpcUrl: env.rpcUrl,
    cluster: env.cluster,
    programId: env.programId
  };
}
