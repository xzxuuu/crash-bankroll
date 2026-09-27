"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { ConnectionProvider, WalletProvider } from "@solana/wallet-adapter-react";
import { WalletModalProvider } from "@solana/wallet-adapter-react-ui";
import { WalletAdapterNetwork, type WalletAdapter } from "@solana/wallet-adapter-base";
import { env, UNCONFIGURED_RPC_URL } from "@/lib/env";
import { LocalDevWalletAdapter } from "@/lib/local-wallet";

export type WalletAdapterStatus = "loading" | "ready" | "error";

export interface WalletRuntimeState {
  readonly status: WalletAdapterStatus;
  readonly error: string | null;
  readonly retry: () => void;
  readonly reportError: (message: string) => void;
}

const WalletRuntimeContext = createContext<WalletRuntimeState | null>(null);

export function useWalletRuntime(): WalletRuntimeState {
  const value = useContext(WalletRuntimeContext);
  if (value === null) {
    throw new Error("useWalletRuntime must be used within WalletProviders");
  }
  return value;
}

function readDevUri(): string {
  if (typeof window === "undefined") {
    return "local://ephemeral";
  }
  try {
    return window.localStorage.getItem("crash.dev-wallet-uri") ?? "local://ephemeral";
  } catch {
    return "local://ephemeral";
  }
}

export function WalletProviders({ children }: { readonly children: ReactNode }) {
  const [adapters, setAdapters] = useState<WalletAdapter[]>([]);
  const [status, setStatus] = useState<WalletAdapterStatus>("loading");
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const adaptersRef = useRef<WalletAdapter[]>([]);

  const retry = useCallback((): void => {
    setStatus("loading");
    setError(null);
    setReloadToken((value) => value + 1);
  }, []);

  const reportError = useCallback((message: string): void => {
    setStatus("error");
    setError(message);
  }, []);

  useEffect(() => {
    let mounted = true;
    setAdapters([]);
    setStatus("loading");
    setError(null);
    const loadAdapters = async (): Promise<void> => {
      try {
        const [phantomModule, solflareModule] = await Promise.all([
          import("@solana/wallet-adapter-phantom"),
          import("@solana/wallet-adapter-solflare")
        ]);
        if (!mounted) {
          return;
        }
        const network = env.cluster === "mainnet-beta"
          ? WalletAdapterNetwork.Mainnet
          : env.cluster === "testnet"
            ? WalletAdapterNetwork.Testnet
            : WalletAdapterNetwork.Devnet;
        const next: WalletAdapter[] = [
          new phantomModule.PhantomWalletAdapter(),
          new solflareModule.SolflareWalletAdapter({ network }),
          new LocalDevWalletAdapter({ uri: readDevUri() })
        ];
        adaptersRef.current = next;
        setAdapters(next);
        setStatus("ready");
      } catch (reason: unknown) {
        if (mounted) {
          setStatus("error");
          setError(reason instanceof Error ? reason.message : "Wallet adapters failed to load");
        }
      }
    };
    void loadAdapters();
    return () => {
      mounted = false;
      for (const adapter of adaptersRef.current) {
        void adapter.disconnect();
      }
      adaptersRef.current = [];
    };
  }, [reloadToken]);

  return (
    <WalletRuntimeContext.Provider value={{ status, error, retry, reportError }}>
      <ConnectionProvider endpoint={env.rpcUrl ?? UNCONFIGURED_RPC_URL} config={{ commitment: "confirmed" }}>
        <WalletProvider
          wallets={adapters}
          autoConnect={false}
          onError={(walletError) => {
            setStatus("error");
            setError(walletError.message);
          }}
        >
          <WalletModalProvider>{children}</WalletModalProvider>
        </WalletProvider>
      </ConnectionProvider>
    </WalletRuntimeContext.Provider>
  );
}
