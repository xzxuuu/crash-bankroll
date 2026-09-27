declare namespace NodeJS {
  interface ProcessEnv {
    readonly NEXT_PUBLIC_API_URL?: string;
    readonly NEXT_PUBLIC_SOLANA_RPC_URL?: string;
    readonly NEXT_PUBLIC_SOLANA_CLUSTER?: "devnet" | "testnet" | "mainnet-beta";
    readonly NEXT_PUBLIC_PROGRAM_ID?: string;
  }
}
