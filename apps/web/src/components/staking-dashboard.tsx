"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { mintAmountForDeposit, withdrawalAmount, type BankrollState } from "@crash/shared";
import { useWallet } from "@solana/wallet-adapter-react";
import { AppFrame } from "@/components/app-frame";
import { motion } from "framer-motion";
import { useCrashSocket } from "@/hooks/use-crash-socket";
import { useWalletBalance } from "@/hooks/use-wallet-balance";
import { formatLamports, parseSolAmount } from "@/lib/amounts";
import { useOnchainGateway, type WithdrawalStatus } from "@/lib/transaction-gateway";
import { withdrawalMaturity } from "@/lib/withdrawal-maturity";
import { depositRefusal, withdrawalRefusal } from "@/lib/withdrawal-guard";

const MAX_U64 = (1n << 64n) - 1n;
type StakingActionState = "idle" | "pending" | "success" | "error";

function totalValue(bankroll: BankrollState | null): bigint | null {
  return bankroll?.totalSolStaked ?? null;
}

function dateLabel(unbondAt: number): string {
  return new Date(unbondAt * 1_000).toLocaleString();
}

export function StakingDashboard() {
  const { publicKey, connected } = useWallet();
  const { state } = useCrashSocket();
  const { lamports: balance, stale: balanceStale, loading: balanceLoading, refresh: refreshWalletBalance } = useWalletBalance();
  const onchain = useOnchainGateway();
  const [depositAmount, setDepositAmount] = useState("");
  const [withdrawAmount, setWithdrawAmount] = useState("");
  const [depositState, setDepositState] = useState<StakingActionState>("idle");
  const [withdrawState, setWithdrawState] = useState<StakingActionState>("idle");
  const [claimState, setClaimState] = useState<StakingActionState>("idle");
  const [message, setMessage] = useState<string | null>(null);
  const [withdrawalStatus, setWithdrawalStatus] = useState<WithdrawalStatus | null>(null);
  const [withdrawalStatusLoading, setWithdrawalStatusLoading] = useState(false);
  const bankroll = state.bankroll;
  const refreshOnchain = onchain.refresh;
  const depositLamports = useMemo(() => parseSolAmount(depositAmount), [depositAmount]);
  const withdrawLamports = useMemo(() => parseSolAmount(withdrawAmount), [withdrawAmount]);
  const estimatedShares = depositLamports !== null && bankroll !== null ? mintAmountForDeposit(depositLamports, bankroll.totalSolStaked, bankroll.lpSupply) : null;
  const estimatedWithdrawal = withdrawLamports !== null && bankroll !== null ? withdrawalAmount(withdrawLamports, bankroll.totalSolStaked, bankroll.lpSupply) : null;
  const withdrawalQueued = withdrawalStatus?.exists === true;
  const [nowSeconds, setNowSeconds] = useState(() => Math.floor(Date.now() / 1_000));
  useEffect(() => {
    const timer = setInterval(() => setNowSeconds(Math.floor(Date.now() / 1_000)), 1_000);
    return () => clearInterval(timer);
  }, []);
  const maturity =
    withdrawalQueued && withdrawalStatus !== null
      ? withdrawalMaturity(withdrawalStatus.unbondAt, nowSeconds)
      : null;
  const unbondingSeconds = bankroll?.unbondingSeconds;
  const unbondingLabel =
    unbondingSeconds === undefined
      ? "Unbonding period"
      : unbondingSeconds >= 86_400
        ? `${Math.round(unbondingSeconds / 86_400)}-day unbonding period`
        : `${Math.round(unbondingSeconds / 3_600)}-hour unbonding period`;
  const tvl = totalValue(bankroll);

  const refreshWithdrawalStatus = useCallback(async (): Promise<void> => {
    if (onchain.gateway === null) {
      setWithdrawalStatus(null);
      return;
    }
    setWithdrawalStatusLoading(true);
    try {
      setWithdrawalStatus(await onchain.gateway.getWithdrawalRequest());
    } catch (reason: unknown) {
      setWithdrawalStatus(null);
      setMessage(reason instanceof Error ? reason.message : "Unable to read withdrawal request status");
    } finally {
      setWithdrawalStatusLoading(false);
    }
  }, [onchain.gateway]);

  useEffect(() => {
    void refreshWithdrawalStatus();
  }, [refreshOnchain, refreshWithdrawalStatus]);

  const refreshAll = useCallback((): void => {
    refreshWalletBalance();
    refreshOnchain();
    void refreshWithdrawalStatus();
  }, [refreshOnchain, refreshWalletBalance, refreshWithdrawalStatus]);

  const submit = async (event: FormEvent<HTMLFormElement>, kind: "deposit" | "withdraw"): Promise<void> => {
    event.preventDefault();
    setMessage(null);
    const gateway = onchain.gateway;
    if (gateway === null) {
      setMessage(onchain.configurationError ?? "On-chain gateway is not configured.");
      return;
    }
    if (!connected || publicKey === null) {
      setMessage("Connect a wallet before changing the staking position.");
      return;
    }
    if (kind === "deposit") {
      if (balance === null || balanceStale || onchain.feeReserveLamports === null) {
        setMessage("SOL balance is stale or unavailable. Refresh it before depositing.");
        return;
      }
      if (depositLamports === null || depositLamports > MAX_U64) {
        setMessage("Enter a positive SOL amount that fits an unsigned 64-bit integer.");
        return;
      }
      if (depositLamports > balance - onchain.feeReserveLamports) {
        setMessage("Deposit amount plus the transaction fee reserve exceeds available SOL.");
        return;
      }
      const refusal = depositRefusal(bankroll, { amountLamports: depositLamports });
      if (refusal !== undefined) {
        setMessage(refusal);
        return;
      }
      setDepositState("pending");
      try {
        const receipt = await gateway.depositBankroll(depositLamports);
        setDepositState("success");
        setMessage(`Deposit confirmed: ${receipt.signature.slice(0, 8)}…`);
        refreshAll();
      } catch (reason: unknown) {
        const text = reason instanceof Error ? reason.message : "Deposit was not confirmed.";
        setDepositState("error");
        setMessage(text);
        refreshAll();
      }
      return;
    }
    if (balance === null || balanceStale || onchain.feeReserveLamports === null) {
      setMessage("SOL balance is stale or unavailable. Refresh it before queuing a withdrawal.");
      return;
    }
    if (balance < onchain.feeReserveLamports) {
      setMessage("Available SOL does not cover the transaction fee reserve.");
      return;
    }
    if (onchain.lpTokenBalance === null || onchain.lpBalanceLoading || onchain.lpBalanceError !== null) {
      setMessage("LP balance is stale or unavailable. Refresh it before withdrawing.");
      return;
    }
    if (withdrawLamports === null || withdrawLamports > MAX_U64) {
      setMessage("Enter an hSOL amount that fits an unsigned 64-bit integer.");
      return;
    }
    if (bankroll === null) {
      // Every other input is guarded, and this one was not, so a withdraw clicked while the
      // account was still loading dereferenced null and threw instead of explaining itself.
      setMessage("Bankroll is stale or unavailable. Refresh it before withdrawing.");
      return;
    }
    const refusal = withdrawalRefusal(bankroll, {
      lpAmount: withdrawLamports,
      lpBalance: onchain.lpTokenBalance,
      lpSupply: bankroll.lpSupply,
      ...(bankroll.unbondingSeconds === undefined
        ? {}
        : { unbondingSeconds: bankroll.unbondingSeconds }),
      withdrawalQueued
    });
    if (refusal !== undefined) {
      setMessage(refusal);
      return;
    }
    setWithdrawState("pending");
    try {
      const receipt = await gateway.withdrawBankroll(withdrawLamports);
      setWithdrawState("success");
      setMessage(`Withdrawal queued: ${receipt.signature.slice(0, 8)}… It is claimable after the 24h unbonding period.`);
      refreshAll();
    } catch (reason: unknown) {
      const text = reason instanceof Error ? reason.message : "Withdrawal was not confirmed.";
      setWithdrawState("error");
      setMessage(text);
      refreshAll();
    }
  };

  const claim = async (): Promise<void> => {
    const gateway = onchain.gateway;
    if (gateway === null) {
      setMessage(onchain.configurationError ?? "On-chain gateway is not configured.");
      return;
    }
    if (!connected || publicKey === null) {
      setMessage("Connect a wallet before claiming a withdrawal.");
      return;
    }
    setClaimState("pending");
    try {
      const status = await gateway.getWithdrawalRequest();
      setWithdrawalStatus(status);
      if (!status.exists) {
        setMessage("No active withdrawal request exists.");
        setClaimState("error");
        return;
      }
      if (!status.mature) {
        setMessage(`Withdrawal is queued until ${dateLabel(status.unbondAt)}.`);
        setClaimState("error");
        return;
      }
      const receipt = await gateway.claimWithdrawal();
      setClaimState("success");
      setMessage(`Withdrawal claimed: ${receipt.signature.slice(0, 8)}…`);
      refreshAll();
    } catch (reason: unknown) {
      const text = reason instanceof Error ? reason.message : "Withdrawal claim was not confirmed.";
      setClaimState("error");
      setMessage(text);
      refreshAll();
    }
  };

  return (
    <AppFrame connection={state.connection}>
      <div className="page-shell">
        <section className="staking-hero page-intro">
          <div><span className="eyebrow">Vault dashboard / hSOL</span><h1>Put your SOL<br /><em>on the curve.</em></h1><p>Provide liquidity to the crash vault, receive hSOL shares, and keep the house bankroll resilient through volatile rounds.</p></div>
          <div className="hero-orbit" aria-hidden="true"><span /><span /><span /></div>
        </section>
        <section className="staking-metrics" aria-label="Staking overview">
          <motion.div className="metric-card" layout><span>Total SOL staked</span><strong>{bankroll === null ? "—" : `${formatLamports(bankroll.totalSolStaked)} SOL`}</strong><small>Live bankroll snapshot</small></motion.div>
          <motion.div className="metric-card" layout><span>hSOL supply</span><strong>{bankroll === null ? "—" : `${formatLamports(bankroll.lpSupply)} hSOL`}</strong><small>Global share supply</small></motion.div>
          <motion.div className="metric-card" layout><span>Exchange rate</span><strong>{bankroll === null ? "—" : `${bankroll.exchangeRate.toFixed(4)} SOL / hSOL`}</strong><small>Current protocol rate</small></motion.div>
          <motion.div className="metric-card highlight" layout><span>TVL snapshot</span><strong>{tvl === null ? "—" : `${formatLamports(tvl)} SOL`}</strong><small>Total SOL staked only</small></motion.div>
          <motion.div className="metric-card" layout><span>Est. APY</span><strong>—</strong><small>Estimate unavailable without yield history</small></motion.div>
        </section>
        {onchain.gateway === null ? <div className="wide-notice" role="note"><span className="notice-pulse" aria-hidden="true" /><div><strong>On-chain staking actions are paused</strong><p>{onchain.configurationError}</p></div></div> : null}
        <section className="staking-content">
          <div className="staking-forms">
            <form className="panel staking-form" onSubmit={(event) => void submit(event, "deposit")}>
              <div className="panel-heading"><div><span className="eyebrow">Vault entry</span><h2>Deposit SOL</h2></div><span className="form-index">01</span></div>
              <p className="form-description">Convert SOL into hSOL shares at the current vault exchange rate.</p>
              <label htmlFor="deposit-amount">Amount<div className="input-with-suffix"><input id="deposit-amount" inputMode="decimal" value={depositAmount} onChange={(event) => { setDepositAmount(event.target.value); setMessage(null); }} placeholder="0.00" /><span>SOL</span></div></label>
              <div className="form-available"><span>Wallet available</span><strong>{balanceLoading ? "Loading…" : balance === null ? "—" : `${formatLamports(balance)} SOL`}</strong></div>
              <div className="form-available"><span>Transaction fee reserve</span><strong>{onchain.feeReserveLamports === null ? "—" : `${formatLamports(onchain.feeReserveLamports)} SOL`}</strong></div>
              <div className="calculator-result"><span>Estimated shares</span><strong>{estimatedShares === null ? "—" : `${formatLamports(estimatedShares)} hSOL`}</strong></div>
              <button className="primary-button full-width" type="submit" disabled={depositState === "pending" || onchain.gateway === null || !connected || balance === null || balanceStale || onchain.feeReserveLamports === null || depositLamports === null || depositLamports <= 0n}>{depositState === "pending" ? "Confirming…" : "Deposit SOL"}</button>
            </form>
            <form className="panel staking-form" onSubmit={(event) => void submit(event, "withdraw")}>
              <div className="panel-heading"><div><span className="eyebrow">Vault exit</span><h2>Queue withdrawal</h2></div><span className="form-index">02</span></div>
              <p className="form-description">Burn hSOL shares now; SOL becomes claimable after the queue matures.</p>
              <label htmlFor="withdraw-amount">Amount<div className="input-with-suffix"><input id="withdraw-amount" inputMode="decimal" value={withdrawAmount} onChange={(event) => { setWithdrawAmount(event.target.value); setMessage(null); }} placeholder="0.00" /><span>hSOL</span></div></label>
              <div className="form-available"><span>Your LP balance</span><strong>{onchain.lpBalanceLoading ? "Loading…" : onchain.lpTokenBalance === null ? "—" : `${formatLamports(onchain.lpTokenBalance)} hSOL`}</strong></div>
              <div className="calculator-result"><span>Estimated SOL out</span><strong>{estimatedWithdrawal === null ? "—" : `${formatLamports(estimatedWithdrawal)} SOL`}</strong></div>
              <div className="unbonding-callout"><span className="unbonding-icon" aria-hidden="true">◷</span><div><strong>{unbondingLabel}</strong><p>Withdrawals enter the unbonding queue before SOL becomes claimable.</p></div></div>
              <button className="secondary-button full-width" type="submit" disabled={withdrawState === "pending" || withdrawalQueued || onchain.gateway === null || !connected || balance === null || balanceStale || onchain.feeReserveLamports === null || onchain.lpTokenBalance === null || onchain.lpBalanceLoading || onchain.lpBalanceError !== null || withdrawLamports === null || withdrawLamports <= 0n}>{withdrawState === "pending" ? "Queueing…" : withdrawalQueued ? "Withdrawal already queued" : "Queue withdrawal"}</button>
            </form>
          </div>
          <aside className="panel staking-aside">
            <span className="eyebrow">How the vault works</span><h2>Liquidity with a clear clock.</h2>
            <ol className="steps-list"><li><span>01</span><p>Deposit SOL to mint hSOL shares against the live vault.</p></li><li><span>02</span><p>Shares follow the bankroll as round profit and loss resolve.</p></li><li><span>03</span><p>Queue a withdrawal, then claim after the 24h unbonding window.</p></li></ol>
            <div className="aside-stat"><span>Queued withdrawals</span><strong>{bankroll === null ? "—" : `${formatLamports(bankroll.queuedWithdrawals)} SOL`}</strong></div>
            <div className="aside-stat"><span>Vault status</span><strong className={bankroll?.paused === true ? "negative" : "positive"}>{bankroll === null ? "Loading" : bankroll.paused ? "Paused" : "Operational"}</strong></div>
            <div className="withdrawal-status" aria-live="polite"><span>Your withdrawal request</span>{withdrawalStatusLoading ? <strong>Checking…</strong> : withdrawalStatus === null ? <strong>Unavailable</strong> : !withdrawalStatus.exists ? <strong>No active request</strong> : <><strong>{formatLamports(withdrawalStatus.amountLamports)} SOL queued</strong><small title={dateLabel(withdrawalStatus.unbondAt)}>{maturity?.label ?? ""}</small></>}</div>
            <button className="secondary-button full-width" type="button" onClick={() => void claim()} disabled={claimState === "pending" || onchain.gateway === null || !connected || withdrawalStatusLoading || withdrawalQueued && maturity?.claimable !== true}>{claimState === "pending" ? "Checking request…" : "Claim matured withdrawal"}</button>
            <p className="micro-copy">A queue-only withdrawal does not transfer SOL immediately. The claim action reports honestly when no active request exists.</p>
            <p className="micro-copy">Any displayed APY would be an estimate. This build shows no APY until a time-series yield feed is supplied.</p>
          </aside>
        </section>
        <section className="risk-strip"><span>Protocol risk</span><p>Crash outcomes are probabilistic. hSOL is not a stablecoin and can lose value.</p><a className="risk-edge" href="/#fair">Read the math →</a></section>
        {message !== null ? <p className={`form-feedback ${depositState === "error" || withdrawState === "error" || claimState === "error" ? "error" : "success"} global-feedback`} role="status">{message}</p> : null}
      </div>
    </AppFrame>
  );
}
