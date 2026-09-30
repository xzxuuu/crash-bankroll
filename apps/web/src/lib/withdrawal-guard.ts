import { mintAmountForDeposit, withdrawalAmount, type BankrollState } from "@crash/shared";

/**
 * Whether the pool will accept a withdrawal queue, and why not.
 *
 * The program refuses a withdrawal into a paused pool and refuses one whose derived lamport
 * amount is zero. Neither is obvious from the form: a player asks to withdraw some hSOL, and
 * the transaction fails on chain with an error code rather than an explanation.
 *
 * The zero case is the one that bites. The amount paid is floor of lp times the bankroll over
 * the supply, so a player holding a very small share of a large pool can withdraw LP tokens
 * that are worth a fraction of a lamport. The tokens are real, the balance check passes, and
 * the program refuses with an invalid amount, which reads like the contract being broken
 * rather than a rounding that comes out at zero.
 */
export const withdrawalRefusal = (
  bankroll: BankrollState | null,
  input: {
    readonly lpAmount: bigint;
    readonly lpBalance: bigint;
    readonly lpSupply: bigint;
    readonly unbondingSeconds?: number | null;
    readonly withdrawalQueued?: boolean;
  }
): string | undefined => {
  if (bankroll === null) {
    return undefined;
  }
  if (bankroll.paused) {
    // A pause stops new risk in both directions, so this is not only about bets.
    return "Withdrawals are paused while the pool is paused. Queued withdrawals still unbond and pay out.";
  }
  if (input.withdrawalQueued === true) {
    return "A withdrawal is already queued for this wallet.";
  }
  if (input.unbondingSeconds === 0) {
    return "This pool has no unbonding period configured, so a withdrawal cannot be queued.";
  }
  if (input.lpAmount <= 0n) {
    return "Enter an hSOL amount greater than zero.";
  }
  if (input.lpAmount > input.lpBalance) {
    return "Withdrawal amount exceeds the connected wallet LP balance.";
  }
  const amount = withdrawalAmount(input.lpAmount, bankroll.totalSolStaked, input.lpSupply);
  if (amount <= 0n) {
    // floor(lp * bankroll / supply) came out at nothing, so the program would refuse it
    return "That hSOL amount is too small to be worth any SOL at the current pool ratio.";
  }
  return undefined;
};
/**
 * Whether the pool will accept a deposit, and why not.
 *
 * The program refuses a deposit into a paused pool and refuses one that would mint no LP at
 * all. The second is the mirror of the withdrawal case: the LP minted is floor of the deposit
 * times the supply over the bankroll, so on a pool that has grown faster than the deposit,
 * a small deposit can be worth no LP token at all. The player's SOL is real, the balance check
 * passes, and the program refuses with an invalid amount.
 */
export const depositRefusal = (
  bankroll: BankrollState | null,
  input: { readonly amountLamports: bigint }
): string | undefined => {
  if (bankroll === null) {
    return undefined;
  }
  if (bankroll.paused) {
    return "Deposits are paused while the pool is paused. Deposits are the direction a pause exists to stop, and queued withdrawals still unbond and pay out.";
  }
  if (input.amountLamports <= 0n) {
    return "Enter a SOL amount greater than zero.";
  }
  const minted = mintAmountForDeposit(
    input.amountLamports,
    bankroll.totalSolStaked,
    bankroll.lpSupply
  );
  if (minted <= 0n) {
    return "That SOL amount is too small to mint any LP at the current pool ratio.";
  }
  return undefined;
};
