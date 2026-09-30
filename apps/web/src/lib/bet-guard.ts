import { MAX_NET_PROFIT_BPS, type BankrollState } from "@crash/shared";

/**
 * Whether the pool is closed to new bets, and why.
 *
 * The program refuses a bet into a paused pool, so a player who is not told would sign a
 * transaction and then watch it fail, with the rejection arriving from the chain rather than
 * from the form. The socket already carries the flag and the staking panel already shows it;
 * the bet form is the place it actually has to land, because that is where the money goes out.
 *
 * A pause stops new risk rather than freezing players who are owed, so the message says the
 * round still settles and cashouts still pay. Saying only "paused" reads as "everything is
 * stopped", which is not true and would worry someone holding a bet for no reason.
 */
export const poolAcceptsBets = (bankroll: BankrollState | null): boolean =>
  bankroll === null || !bankroll.paused;

/**
 * The program's cap on a single bet's net profit, as a fraction in basis points.
 *
 * The program enforces two independent caps on a bet: net profit against this, and gross
 * payout against the pool's own ratio. Checking only the gross one means a pool whose payout
 * ratio has been widened above this cap lets a player fill the form and have the program
 * refuse the bet with a reserve violation. The value is pinned against the program's by the
 * shared test vectors, so the two cannot quietly drift apart.
 */
export { MAX_NET_PROFIT_BPS };

/** Whether the house can take this bet at all, given both caps the program enforces. */
export const houseCanCoverBet = (input: {
  readonly bankroll: BankrollState | null;
  readonly amountLamports: bigint;
  readonly projectedPayout: bigint;
}): { readonly ok: true } | { readonly ok: false; readonly reason: string } => {
  const bankroll = input.bankroll;
  if (bankroll === null) {
    return { ok: true };
  }
  const maxPayoutRatioBps = bankroll.maxPayoutRatioBps;
  if (
    maxPayoutRatioBps !== undefined &&
    input.projectedPayout * 10_000n > bankroll.totalSolStaked * BigInt(maxPayoutRatioBps)
  ) {
    return {
      ok: false,
      reason: "The house cannot cover this payout at the current bankroll size."
    };
  }
  const maxNetProfitBps = bankroll.maxNetProfitBps ?? MAX_NET_PROFIT_BPS;
  const profit = input.projectedPayout - input.amountLamports;
  if (profit > 0n && profit * 10_000n > bankroll.totalSolStaked * BigInt(maxNetProfitBps)) {
    return {
      ok: false,
      reason: "This bet's profit is above the house's cap on a single bet."
    };
  }
  return { ok: true };
};

export const POOL_PAUSED_MESSAGE =
  "Betting is paused while the pool is paused. The round in progress still settles and cashouts still pay.";
