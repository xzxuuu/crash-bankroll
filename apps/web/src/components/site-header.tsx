"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { useWalletModal } from "@solana/wallet-adapter-react-ui";
import type { SocketConnectionState } from "@/hooks/use-crash-socket";
import { useWalletRuntime } from "@/components/wallet-providers";
import { env } from "@/lib/env";

interface SiteHeaderProps {
  readonly connection: SocketConnectionState;
}

const connectionCopy: Record<SocketConnectionState, string> = {
  offline: "Feed offline",
  connecting: "Connecting",
  connected: "Live feed",
  reconnecting: "Reconnecting",
  error: "Feed unavailable"
};

function shorten(value: string | undefined, size = 5): string {
  return value === undefined ? "not set" : `${value.slice(0, size)}…${value.slice(-size)}`;
}

export function SiteHeader({ connection }: SiteHeaderProps) {
  const pathname = usePathname();
  const { wallet, publicKey, connected, connecting, connect, disconnect } = useWallet();
  const { setVisible } = useWalletModal();
  const runtime = useWalletRuntime();
  const [devUriOpen, setDevUriOpen] = useState(false);
  const [devUri, setDevUri] = useState("local://ephemeral");

  const handleWalletAction = (): void => {
    if (wallet === null) {
      setVisible(true);
      return;
    }
    void connect().catch((reason: unknown) => {
      runtime.reportError(reason instanceof Error ? reason.message : "Wallet connection failed");
    });
  };

  const saveDevUri = (): void => {
    const normalized = devUri.trim() || "local://ephemeral";
    window.localStorage.setItem("crash.dev-wallet-uri", normalized);
    setDevUri(normalized);
    setDevUriOpen(false);
    window.location.reload();
  };

  return (
    <header className="site-header">
      <div className="shell header-inner">
        <Link className="brand" href="/" aria-label="Orbit Crash home">
          <span className="brand-mark" aria-hidden="true"><span /><span /><span /></span>
          <span className="brand-copy"><strong>ORBIT</strong><small>CRASH PROTOCOL</small></span>
        </Link>
        <nav className="main-nav" aria-label="Primary navigation">
          <Link className={pathname === "/" ? "nav-link active" : "nav-link"} href="/" aria-current={pathname === "/" ? "page" : undefined}>Play</Link>
          <Link className={pathname === "/staking" ? "nav-link active" : "nav-link"} href="/staking" aria-current={pathname === "/staking" ? "page" : undefined}>Staking</Link>
          <a className="nav-link" href="/#fair">Provably fair</a>
          <a className="nav-link" href="/#stats">Stats</a>
        </nav>
        <div className="header-actions">
          <div className={`feed-pill ${connection}`} role="status" aria-live="polite">
            <span className="status-dot" aria-hidden="true" />
            <span>{connectionCopy[connection]}</span>
          </div>
          <div className="network-pill" title={`Program ${shorten(env.programId)}`}>
            <span>NETWORK</span>
            <strong>{env.cluster ?? "unconfigured"}</strong>
            <small>{env.programId === undefined ? "program unset" : shorten(env.programId)}</small>
          </div>
          <div className="wallet-area">
            {connected && publicKey !== null ? (
              <button className="wallet-connected" type="button" onClick={() => void disconnect()}>
                <span className="wallet-identicon" aria-hidden="true">{publicKey.toBase58().slice(0, 2)}</span>
                <span>{publicKey.toBase58().slice(0, 4)}…{publicKey.toBase58().slice(-4)}</span>
              </button>
            ) : (
              <button className="connect-button" type="button" onClick={handleWalletAction} disabled={connecting || runtime.status === "loading"}>
                {connecting ? "Connecting…" : wallet === null ? "Choose wallet" : `Connect ${wallet.adapter.name}`}
              </button>
            )}
            {runtime.status !== "ready" ? (
              <div className={`wallet-runtime ${runtime.status}`} role={runtime.status === "error" ? "alert" : "status"}>
                <span>{runtime.status === "loading" ? "Loading adapters" : runtime.error ?? "Adapter error"}</span>
                {runtime.status === "error" ? <button type="button" onClick={runtime.retry}>Retry</button> : null}
              </div>
            ) : null}
            <details className="dev-wallet" open={devUriOpen} onToggle={(event) => setDevUriOpen(event.currentTarget.open)}>
              <summary aria-label="Open local developer wallet options">DEV</summary>
              <div className="dev-popover">
                <strong>Local / dev URI</strong>
                <p>Use an ephemeral browser signer against a local validator only.</p>
                <label htmlFor="dev-wallet-uri">Signer URI</label>
                <input id="dev-wallet-uri" value={devUri} onChange={(event) => setDevUri(event.target.value)} />
                <button type="button" onClick={saveDevUri}>Save &amp; reload</button>
              </div>
            </details>
          </div>
        </div>
      </div>
    </header>
  );
}
