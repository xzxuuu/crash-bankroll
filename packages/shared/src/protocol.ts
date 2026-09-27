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

export interface BankrollState {
  readonly totalSolStaked: bigint;
  readonly lpSupply: bigint;
  readonly exchangeRate: number;
  readonly activeProfitReserve: bigint;
  readonly activeWagerReserve?: bigint;
  readonly queuedWithdrawals: bigint;
  readonly paused: boolean;
  readonly maxPayoutRatioBps?: number;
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
