import type { BankrollState } from "@crash/shared";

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

export const POOL_PAUSED_MESSAGE =
  "Betting is paused while the pool is paused. The round in progress still settles and cashouts still pay.";
