"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { motion } from "framer-motion";
import bs58 from "bs58";
import { cashoutRequestSigningMessage, type CashoutRequest } from "@crash/shared";
import { useWallet } from "@solana/wallet-adapter-react";
import { AppFrame } from "@/components/app-frame";
import { BettingPanel, type CashoutActionState, type PlaceBetState } from "@/components/betting-panel";
import { CrashGraph } from "@/components/crash-graph";
import { FairVerifier } from "@/components/fair-verifier";
import { LiveBets } from "@/components/live-bets";
import { StatsSection } from "@/components/stats-section";
import { useCrashSocket } from "@/hooks/use-crash-socket";
import { useWalletBalance } from "@/hooks/use-wallet-balance";
import { isAuthoritativeCashoutBet, isMatchingCashoutAck, type PendingCashout } from "@/lib/cashout-lifecycle";
import { formatBps, formatLamports, formatMultiplier } from "@/lib/amounts";
import { useOnchainGateway } from "@/lib/transaction-gateway";

function createRequestId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.floor(Math.random() * 1_000_000_000).toString(36)}`;
}

function createNonce(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID().replaceAll("-", "");
  }
  return `${Date.now().toString()}${Math.floor(Math.random() * 1_000_000_000).toString()}`;
}

function cashoutCopy(state: CashoutActionState): string | null {
  switch (state) {
    case "pending":
      return "Waiting for your wallet signature…";
    case "sent":
      return "Signed request sent. Awaiting relay acknowledgement.";
    case "accepted":
      return "Relay accepted the request. Awaiting the authoritative bet event.";
    case "settled":
      return "Cashout confirmed in the authoritative live bet ledger.";
    case "rejected":
      return "Cashout request was rejected. You can retry while the bet remains open.";
    case "idle":
      return null;
  }
}

const roundStatusLabel = (status: string): string => {
  switch (status) {
    case "voided":
      return "voided by the operator";
    case "countdown":
      return "countdown";
    default:
      return status;
  }
};

export function GameDashboard() {
  const { state, sendCashoutRequest, retry } = useCrashSocket();
  const { publicKey, signMessage } = useWallet();
  const { lamports: walletBalance, stale: walletBalanceStale, refresh: refreshWalletBalance } = useWalletBalance();
  const onchain = useOnchainGateway();
  const [placeBetState, setPlaceBetState] = useState<PlaceBetState>("idle");
  const [placeBetMessage, setPlaceBetMessage] = useState<string | null>(null);
  const [cashoutState, setCashoutState] = useState<CashoutActionState>("idle");
  const [cashoutMessage, setCashoutMessage] = useState<string | null>(null);
  const cashoutLockRef = useRef(false);
  const pendingCashoutRef = useRef<PendingCashout | null>(null);
  const placedRoundRef = useRef<number | null>(null);
  const currentPlayer = publicKey?.toBase58() ?? null;
  const ownBet = state.bets.find((bet) => bet.player === currentPlayer && bet.roundId === state.round?.roundId);
  const hasOpenBet = ownBet !== undefined && !ownBet.claimed && ownBet.cashedOutMultiplier === undefined;
  const isRoundActive = state.round?.status === "active" && state.tick?.status === "active";

  useEffect(() => {
    cashoutLockRef.current = false;
    pendingCashoutRef.current = null;
    placedRoundRef.current = null;
    setCashoutState("idle");
    setCashoutMessage(null);
    setPlaceBetState("idle");
    setPlaceBetMessage(null);
  }, [state.round?.roundId, currentPlayer]);

  useEffect(() => {
    const pending = pendingCashoutRef.current;
    if (pending === null) {
      return;
    }
    const accepted = [...state.cashoutAccepted].reverse().find((message) => isMatchingCashoutAck(pending, message));
    if (accepted !== undefined && cashoutState !== "accepted" && cashoutState !== "settled") {
      pendingCashoutRef.current = { ...pending, betId: accepted.bet.id };
      setCashoutState("accepted");
      setCashoutMessage(cashoutCopy("accepted"));
    }
  }, [cashoutState, state.cashoutAccepted]);

  useEffect(() => {
    const pending = pendingCashoutRef.current;
    if (pending === null || cashoutState !== "accepted") {
      return;
    }
    const authoritative = state.bets.find((bet) => isAuthoritativeCashoutBet(pending, bet));
    if (authoritative !== undefined) {
      pendingCashoutRef.current = null;
      setCashoutState("settled");
      setCashoutMessage(cashoutCopy("settled"));
    }
  }, [cashoutState, state.bets]);

  useEffect(() => {
    const pending = pendingCashoutRef.current;
    if (pending === null) {
      return;
    }
    const requestError = [...state.requestErrors].reverse().find((message) => message.requestId === pending.requestId);
    if (requestError !== undefined && cashoutState !== "rejected") {
      pendingCashoutRef.current = null;
      setCashoutState("rejected");
      setCashoutMessage(requestError.message);
    }
  }, [cashoutState, state.requestErrors]);

  useEffect(() => {
    if (placeBetState === "success" && ownBet !== undefined && placedRoundRef.current === ownBet.roundId) {
      setPlaceBetMessage("Bet confirmed by the authoritative live feed.");
    }
  }, [ownBet, placeBetState]);

  const handlePlaceBet = useCallback(async (amountLamports: bigint, autoCashout: number) => {
    const round = state.round;
    if (onchain.gateway === null || round === null || (round.status !== "waiting" && round.status !== "countdown")) {
      throw new Error("A configured wallet and a waiting/countdown round are required.");
    }
    setPlaceBetState("pending");
    setPlaceBetMessage("Simulating before submission…");
    placedRoundRef.current = round.roundId;
    try {
      const receipt = await onchain.gateway.placeBet(round.roundId, amountLamports, autoCashout);
      setPlaceBetState("success");
      setPlaceBetMessage(`Transaction ${receipt.signature.slice(0, 8)}… confirmed. Waiting for the authoritative bet feed.`);
      refreshWalletBalance();
      onchain.refresh();
      return receipt;
    } catch (reason: unknown) {
      const message = reason instanceof Error ? reason.message : "The bet transaction was not confirmed.";
      setPlaceBetState("error");
      setPlaceBetMessage(message);
      refreshWalletBalance();
      onchain.refresh();
      throw new Error(message);
    }
  }, [onchain, refreshWalletBalance, state.round]);

  const handleCashout = useCallback(async (): Promise<void> => {
    if (cashoutLockRef.current) {
      return;
    }
    if (publicKey === null || signMessage === undefined || state.round === null || state.tick === null || !isRoundActive || !hasOpenBet) {
      setCashoutState("rejected");
      setCashoutMessage("An open bet, an active round, and a message-signing wallet are required.");
      return;
    }
    cashoutLockRef.current = true;
    setCashoutState("pending");
    setCashoutMessage(cashoutCopy("pending"));
    const requestId = createRequestId();
    try {
      const multiplier = Math.round(state.tick.multiplier);
      const issuedAt = Date.now();
      const nonce = createNonce();
      const signingMessage = cashoutRequestSigningMessage({
        roundId: state.round.roundId,
        player: publicKey.toBase58(),
        multiplier,
        issuedAt,
        nonce
      });
      const signatureBytes = await signMessage(new TextEncoder().encode(signingMessage));
      const request: CashoutRequest = {
        type: "cashout_request",
        requestId,
        roundId: state.round.roundId,
        player: publicKey.toBase58(),
        multiplier,
        issuedAt,
        nonce,
        signature: bs58.encode(signatureBytes)
      };
      const sent = sendCashoutRequest(request);
      if (!sent) {
        setCashoutState("rejected");
        setCashoutMessage(cashoutCopy("rejected"));
        return;
      }
      pendingCashoutRef.current = {
        requestId,
        roundId: state.round.roundId,
        player: publicKey.toBase58()
      };
      setCashoutState("sent");
      setCashoutMessage(cashoutCopy("sent"));
    } catch (reason: unknown) {
      pendingCashoutRef.current = null;
      setCashoutState("rejected");
      setCashoutMessage(reason instanceof Error ? reason.message : "Wallet signature was not completed.");
    } finally {
      cashoutLockRef.current = false;
    }
  }, [hasOpenBet, isRoundActive, publicKey, sendCashoutRequest, signMessage, state.round, state.tick]);

  const currentMultiplier = state.tick?.multiplier;
  const connectionLabel = state.connection === "connected" ? "Live" : state.connection === "reconnecting" ? "Reconnecting" : state.connection === "connecting" ? "Connecting" : "Offline";
  const latestRequestError = state.requestErrors.at(-1);

  return (
    <AppFrame connection={state.connection}>
      <div className="page-shell game-page">
        <section className="game-hero page-intro">
          <div className="hero-copy">
            <div className="hero-kicker"><span className="live-pulse" /> Round {state.round?.roundId ?? "—"} <span className="kicker-divider" /> {connectionLabel}</div>
            <h1>Catch the curve.<br /><em>Beat the crash.</em></h1>
            <p>One line. One moment. A transparent, client-verifiable crash game with a 20Hz server-driven round feed.</p>
            <div className="hero-inline-stats"><div><span>Current round</span><strong>{state.round === null ? "—" : roundStatusLabel(state.round.status)}</strong></div><div><span>House edge</span><strong>{formatBps(state.round?.houseEdgeBps)}</strong></div><div><span>Bankroll</span><strong>{state.bankroll === null ? "—" : `${formatLamports(state.bankroll.totalSolStaked)} SOL`}</strong></div></div>
          </div>
          <div className="hero-signal" aria-hidden="true"><div className="signal-ring ring-one" /><div className="signal-ring ring-two" /><div className="signal-core"><span /></div><div className="signal-label label-top">HASH / 256</div><div className="signal-label label-bottom">TICK / 20Hz</div></div>
        </section>
        {state.connection !== "connected" ? <div className={`connection-banner ${state.connection === "error" ? "error" : ""}`} role="status"><span className="banner-dot" /><span>{state.connection === "connecting" ? "Connecting to the round feed. The graph will stay honest until server ticks arrive." : state.connection === "reconnecting" ? "The feed dropped. Reconnecting with bounded backoff; no synthetic ticks are being shown." : "Live feed offline. Start the API or check NEXT_PUBLIC_API_URL to see rounds."}</span>{state.error !== null ? <small>{state.error}</small> : null}<button type="button" onClick={retry}>Retry feed</button></div> : null}
        {latestRequestError !== undefined ? <div className="request-error-banner" role="alert"><span>Request error</span><strong>{latestRequestError.message}</strong></div> : null}
        <section className="game-layout" aria-label="Crash game">
          <div className="game-main-column"><CrashGraph round={state.round} tick={state.tick} /><LiveBets bets={state.bets} tick={state.tick} currentPlayer={currentPlayer} /></div>
          <aside className="game-side-column">
            <BettingPanel
              round={state.round}
              tick={state.tick}
              bankroll={state.bankroll}
              balance={walletBalance}
              balanceStale={walletBalanceStale}
              feeReserveLamports={onchain.feeReserveLamports}
              publicKey={publicKey}
              hasOpenBet={hasOpenBet}
              feedConnected={state.connection === "connected"}
              gateway={onchain.gateway}
              gatewayError={onchain.configurationError}
              placeBetState={placeBetState}
              placeBetMessage={placeBetMessage}
              onPlaceBet={handlePlaceBet}
              cashoutState={cashoutState}
              cashoutMessage={cashoutMessage}
              onCashout={() => void handleCashout()}
            />
            <motion.div className="panel quick-read" whileHover={{ y: -2 }}><span className="eyebrow">How to play</span><div className="quick-read-value"><strong>{formatMultiplier(currentMultiplier)}</strong><span>server tick</span></div><p>Place a bet during the next-round window, then cash out manually or let the relayer cash out automatically when the on-chain target is reached.</p><div className="quick-read-line"><span>Curve model</span><strong>Exponential / 6%</strong></div><div className="quick-read-line"><span>Instant crash</span><strong>1.00x band</strong></div></motion.div>
          </aside>
        </section>
        <StatsSection round={state.round} bankroll={state.bankroll} />
        <FairVerifier round={state.round} />
      </div>
    </AppFrame>
  );
}
