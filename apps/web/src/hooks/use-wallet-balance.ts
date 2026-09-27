"use client";

import { useCallback, useEffect, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";

export interface WalletBalanceState {
  readonly lamports: bigint | null;
  readonly loading: boolean;
  readonly stale: boolean;
  readonly error: string | null;
  readonly refresh: () => void;
}

interface BalanceSnapshot {
  readonly key: string | null;
  readonly lamports: bigint | null;
  readonly error: string | null;
}

export function useWalletBalance(): WalletBalanceState {
  const { connection } = useConnection();
  const { publicKey } = useWallet();
  const currentKey = publicKey?.toBase58() ?? null;
  const [snapshot, setSnapshot] = useState<BalanceSnapshot>({ key: null, lamports: null, error: null });
  const [loading, setLoading] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setSnapshot({ key: currentKey, lamports: null, error: null });
    setLoading(currentKey !== null);
    if (currentKey === null || publicKey === null) {
      setLoading(false);
      return () => {
        cancelled = true;
      };
    }
    void connection.getBalance(publicKey, "confirmed").then((value) => {
      if (!cancelled) {
        setSnapshot({ key: currentKey, lamports: BigInt(value), error: null });
        setLoading(false);
      }
    }).catch((reason: unknown) => {
      if (!cancelled) {
        setSnapshot({
          key: currentKey,
          lamports: null,
          error: reason instanceof Error ? reason.message : "Unable to read wallet balance"
        });
        setLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [connection, currentKey, publicKey, refreshToken]);

  const refresh = useCallback((): void => {
    setRefreshToken((value) => value + 1);
  }, []);

  const keyMatches = snapshot.key === currentKey;
  const lamports = keyMatches ? snapshot.lamports : null;
  const error = keyMatches ? snapshot.error : null;
  return {
    lamports,
    loading: loading || !keyMatches,
    stale: currentKey === null || !keyMatches || loading || lamports === null || error !== null,
    error,
    refresh
  };
}
