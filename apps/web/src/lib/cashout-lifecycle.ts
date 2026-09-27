import type { CashoutAcceptedMessage, LiveBet } from "@crash/shared";

export interface PendingCashout {
  readonly requestId: string;
  readonly roundId: number;
  readonly player: string;
  readonly betId?: string;
}

export function isMatchingCashoutAck(pending: PendingCashout, accepted: CashoutAcceptedMessage): boolean {
  return pending.requestId === accepted.requestId && pending.roundId === accepted.bet.roundId && pending.player === accepted.bet.player;
}

export function isAuthoritativeCashoutBet(pending: PendingCashout, bet: LiveBet): boolean {
  if (pending.betId !== undefined) {
    return pending.betId === bet.id &&
      pending.roundId === bet.roundId &&
      pending.player === bet.player &&
      (bet.claimed || bet.cashedOutMultiplier !== undefined || bet.payout !== undefined);
  }
  return pending.roundId === bet.roundId && pending.player === bet.player && (bet.claimed || bet.cashedOutMultiplier !== undefined || bet.payout !== undefined);
}
