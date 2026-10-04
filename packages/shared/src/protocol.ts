export type RoundStatus =
  | "waiting"
  | "countdown"
  | "active"
  | "crashed"
  | "settled"
  | "voided";

export interface RoundState {
  readonly roundId: number;
  readonly status: RoundStatus;
  readonly commitment: string;
  readonly clientCommitment: string;
  readonly clientSeed: string;
  readonly houseEdgeBps: number;
  readonly revealedSeed?: string;
  readonly crashMultiplier?: number;
  readonly startAt?: number;
  readonly crashAt?: number;
  readonly totalWagered: bigint;
  readonly totalPayout: bigint;
  readonly totalBets: number;
}

export interface TickState {
  readonly roundId: number;
  readonly status: "active" | "crashed";
  readonly elapsedMs: number;
  readonly multiplier: number;
  readonly serverTime: number;
  readonly bets: number;
  readonly totalWagered: bigint;
}

/**
 * The program's cap on a single bet's net profit, in basis points.
 *
 * A mirror of the program's own constant, kept honest by the shared test vectors, which the
 * program is also tested against. A client that checks the wrong one of the two caps the
 * program enforces offers bets the program will refuse.
 */
export const MAX_NET_PROFIT_BPS = 100;

// The range the authority may set the pool's payout ratio to. Exported because the client
// validates a ratio reported by the pool against them, and a range checked against the wrong
// numbers is not a check: this used to accept anything up to 10000 while the program stops at
// 5000, so a ratio the program would refuse was accepted and used to compute a payout cap.
export const MIN_MAX_PAYOUT_RATIO_BPS = 1;
export const MAX_MAX_PAYOUT_RATIO_BPS = 5_000;

export interface BankrollState {
  readonly totalSolStaked: bigint;
  readonly lpSupply: bigint;
  readonly exchangeRate: number;
  readonly activeProfitReserve: bigint;
  readonly activeWagerReserve?: bigint;
  readonly queuedWithdrawals: bigint;
  readonly paused: boolean;
  readonly maxPayoutRatioBps?: number;
  // The program's own cap on a single bet's net profit. The program enforces both this and
  // the gross payout ratio, and a client that checks only one offers bets the program refuses.
  // The value is pinned to the shared test vectors so the two cannot drift.
  readonly maxNetProfitBps?: number;
  readonly unbondingSeconds?: number;
}

export interface LiveBet {
  readonly id: string;
  readonly roundId: number;
  readonly player: string;
  readonly playerLabel: string;
  readonly amount: bigint;
  readonly cashedOutMultiplier?: number;
  readonly payout?: bigint;
  readonly claimed: boolean;
  readonly createdAt: number;
}

export interface CashoutRequest {
  readonly type: "cashout_request";
  readonly requestId: string;
  readonly roundId: number;
  readonly player: string;
  readonly multiplier: number;
  readonly issuedAt: number;
  readonly nonce: string;
  readonly signature: string;
}

export interface SubscribeRequest {
  readonly type: "subscribe";
}

export interface PingRequest {
  readonly type: "ping";
  readonly nonce: number;
}

export type ClientMessage =
  | CashoutRequest
  | SubscribeRequest
  | PingRequest;

export interface HelloMessage {
  readonly type: "hello";
  readonly round: RoundState;
  readonly bankroll: BankrollState;
  readonly recentBets: readonly LiveBet[];
  readonly serverTime: number;
}

export interface TickMessage {
  readonly type: "tick";
  readonly tick: TickState;
}

export interface RoundMessage {
  readonly type: "round";
  readonly round: RoundState;
}

export interface BetMessage {
  readonly type: "bet";
  readonly bet: LiveBet;
}

export interface CashoutAcceptedMessage {
  readonly type: "cashout_accepted";
  readonly requestId: string;
  readonly bet: LiveBet;
}

export interface BankrollMessage {
  readonly type: "bankroll";
  readonly bankroll: BankrollState;
}

export interface PongMessage {
  readonly type: "pong";
  readonly nonce: number;
  readonly serverTime: number;
}

export interface ErrorMessage {
  readonly type: "error";
  readonly code: string;
  readonly message: string;
  readonly requestId?: string;
}

export type ServerMessage =
  | HelloMessage
  | TickMessage
  | RoundMessage
  | BetMessage
  | CashoutAcceptedMessage
  | BankrollMessage
  | PongMessage
  | ErrorMessage;

// The range an unbonding period may be set to, exported for the same reason as the payout ratio
// bounds: the client validates a value reported by the pool against its own copy, and those
// copies are only a check on the program while they agree.
export const MIN_UNBONDING_SECONDS = 1;
export const MAX_UNBONDING_SECONDS = 2_592_000;