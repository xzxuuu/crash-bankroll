"use client";

import { useMemo, useState, type FormEvent } from "react";
import {
  ONE_X,
  payoutLamports,
  type BankrollState,
  type RoundState,
  type TickState
} from "@crash/shared";
import type { PublicKey } from "@solana/web3.js";
import { formatLamports, parseMultiplier, parseSolAmount } from "@/lib/amounts";
import type { MutationReceipt, OnchainGateway } from "@/lib/transaction-gateway";
import { POOL_PAUSED_MESSAGE, poolAcceptsBets } from "@/lib/bet-guard";

const MAX_U64 = (1n << 64n) - 1n;

export type PlaceBetState = "idle" | "pending" | "success" | "error";
export type CashoutActionState = "idle" | "pending" | "sent" | "accepted" | "rejected" | "settled";

interface BettingPanelProps {
  readonly round: RoundState | null;
  readonly tick: TickState | null;
  readonly bankroll: BankrollState | null;
  readonly balance: bigint | null;
  readonly balanceStale: boolean;
  readonly feeReserveLamports: bigint | null;
  readonly publicKey: PublicKey | null;
  readonly hasOpenBet: boolean;
  readonly feedConnected: boolean;
  readonly gateway: OnchainGateway | null;
  readonly gatewayError: string | null;
  readonly placeBetState: PlaceBetState;
  readonly placeBetMessage: string | null;
  readonly onPlaceBet: (amountLamports: bigint, autoCashout: number) => Promise<MutationReceipt>;
  readonly cashoutState: CashoutActionState;
  readonly cashoutMessage: string | null;
  readonly onCashout: () => void;
}

function setAmountFromLamports(setter: (value: string) => void, value: bigint): void {
  setter(formatLamports(value, 9).replace(/,/g, ""));
}

export function BettingPanel({
  round,
  tick,
  bankroll,
  balance,
  balanceStale,
  feeReserveLamports,
  publicKey,
  hasOpenBet,
  feedConnected,
  gateway,
  gatewayError,
  placeBetState,
  placeBetMessage,
  onPlaceBet,
  cashoutState,
  cashoutMessage,
  onCashout
}: BettingPanelProps) {
  const [amount, setAmount] = useState("");
  const [autoCashout, setAutoCashout] = useState("2.00");
  const [formError, setFormError] = useState<string | null>(null);
  const amountLamports = useMemo(() => parseSolAmount(amount), [amount]);
  const autoMultiplier = useMemo(() => parseMultiplier(autoCashout), [autoCashout]);
  const roundOpen = round?.status === "waiting" || round?.status === "countdown";
  const availableBalance = balance !== null && feeReserveLamports !== null && balance > feeReserveLamports
    ? balance - feeReserveLamports
    : 0n;
  const canCashout = round?.status === "active" && tick?.status === "active" && publicKey !== null && hasOpenBet && feedConnected;
  const projectedPayout = amountLamports !== null && autoMultiplier !== null ? payoutLamports(amountLamports, autoMultiplier) : null;
  const pending = placeBetState === "pending";

  const placeBet = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setFormError(null);
    if (gateway === null) {
      setFormError(gatewayError ?? "Connect a configured wallet to place a bet.");
      return;
    }
    if (pending) {
      return;
    }
    if (publicKey === null) {
      setFormError("Connect a wallet before placing a bet.");
      return;
    }
    if (balance === null || balanceStale || feeReserveLamports === null) {
      setFormError("Wallet balance is stale or unavailable. Refresh it before placing a bet.");
      return;
    }
    if (amountLamports === null || amountLamports <= 0n || amountLamports > MAX_U64) {
      setFormError("Enter a positive SOL amount that fits an unsigned 64-bit integer.");
      return;
    }
    if (amountLamports > availableBalance) {
      setFormError("Bet amount plus the transaction fee reserve exceeds the available wallet SOL.");
      return;
    }
    if (autoMultiplier === null || autoMultiplier < ONE_X) {
      setFormError("Auto-cashout must be at least 1.00x.");
      return;
    }
    if (projectedPayout === null || projectedPayout > MAX_U64) {
      setFormError("The requested payout exceeds the unsigned 64-bit limit.");
      return;
    }
    const maxPayoutRatioBps = bankroll?.maxPayoutRatioBps;
    if (
      maxPayoutRatioBps !== undefined &&
      projectedPayout * 10_000n > bankroll!.totalSolStaked * BigInt(maxPayoutRatioBps)
    ) {
      setFormError("The house cannot cover this payout at the current bankroll size.");
      return;
    }
    if (!poolAcceptsBets(bankroll)) {
      setFormError(POOL_PAUSED_MESSAGE);
      return;
    }
    if (!roundOpen) {
      setFormError("Bets are only accepted while the next round is waiting or counting down.");
      return;
    }
    try {
      await onPlaceBet(amountLamports, autoMultiplier);
    } catch (reason: unknown) {
      setFormError(reason instanceof Error ? reason.message : "The bet transaction was not confirmed.");
    }
  };

  const cashoutLabel = cashoutState === "pending"
    ? "Awaiting signature…"
    : cashoutState === "sent"
      ? "Sent"
      : cashoutState === "accepted"
        ? "Accepted"
        : cashoutState === "settled"
          ? "Settled"
          : "Cash out now";

  return (
    <section className="panel betting-panel" aria-labelledby="betting-title">
      <div className="panel-heading">
        <div><span className="eyebrow">Next round / manual control</span><h2 id="betting-title">Place your bet</h2></div>
        <span className={`round-chip ${roundOpen ? "open" : "closed"}`}>{roundOpen ? "Betting open" : "Betting closed"}</span>
      </div>
      <div className="balance-line"><span>Available wallet SOL after fee reserve</span><strong>{balance === null || feeReserveLamports === null ? "—" : formatLamports(availableBalance)}</strong></div>
      {balanceStale && publicKey !== null ? <p className="field-hint balance-warning" role="status">Wallet balance is stale or unavailable; mutations are disabled until it refreshes.</p> : null}
      <form onSubmit={(event) => void placeBet(event)} noValidate>
        <div className="field-group">
          <div className="field-label-row"><label htmlFor="bet-amount">Bet amount</label><div className="quick-actions"><button type="button" onClick={() => setAmountFromLamports(setAmount, availableBalance / 2n)} disabled={availableBalance <= 0n || pending}>Half</button><button type="button" onClick={() => setAmountFromLamports(setAmount, availableBalance)} disabled={availableBalance <= 0n || pending}>Max</button></div></div>
          <div className="input-with-suffix"><input id="bet-amount" inputMode="decimal" autoComplete="off" value={amount} onChange={(event) => { setAmount(event.target.value); setFormError(null); }} placeholder="0.00" aria-describedby="bet-amount-hint" /><span>SOL</span></div>
          <span id="bet-amount-hint" className="field-hint">Exact u64 lamport validation; fee reserve is subtracted from Max.</span>
        </div>
         <div className="field-group">
           <div className="field-label-row"><label htmlFor="auto-cashout">Auto-cashout</label><span className="field-hint">required on-chain cap</span></div>
          <div className="input-with-suffix"><input id="auto-cashout" inputMode="decimal" autoComplete="off" value={autoCashout} onChange={(event) => { setAutoCashout(event.target.value); setFormError(null); }} placeholder="2.00" /><span>x</span></div>
        </div>
        <div className="payout-preview"><span>Target payout</span><strong>{projectedPayout === null ? "—" : `${formatLamports(projectedPayout)} SOL`}</strong></div>
        {gateway === null ? <div className="config-notice" role="note"><strong>On-chain gateway not ready</strong><span>{gatewayError ?? "Required public RPC, cluster, program ID, and wallet signing are needed."}</span></div> : null}
        {formError !== null ? <p className="form-feedback error" role="alert">{formError}</p> : null}
        {placeBetMessage !== null ? <p className={`form-feedback ${placeBetState === "error" ? "error" : "success"}`} role="status">{placeBetMessage}</p> : null}
        <button className="primary-button full-width" type="submit" disabled={pending || placeBetState === "success" || !roundOpen || publicKey === null || gateway === null || balance === null || balanceStale || feeReserveLamports === null}>
          {pending ? "Confirming…" : placeBetState === "success" ? "Awaiting bet feed" : roundOpen ? "Place bet" : "Next round"}
        </button>
      </form>
      <div className="divider" />
      <div className="cashout-row"><div><span className="eyebrow">Manual request</span><strong>{tick?.status === "active" ? `${(tick.multiplier / 100).toFixed(2)}x available` : "Waiting for active round"}</strong></div><button className="secondary-button" type="button" onClick={onCashout} disabled={!canCashout || cashoutState === "pending" || cashoutState === "sent" || cashoutState === "accepted" || cashoutState === "settled"}>{cashoutLabel}</button></div>
      {cashoutMessage !== null ? <p className={`form-feedback ${cashoutState === "rejected" ? "error" : "success"}`} role="status">{cashoutMessage}</p> : null}
      <p className="micro-copy">Manual cashout signs the shared relay request in your wallet. On-chain settlement still requires the configured gateway.</p>
    </section>
  );
}
