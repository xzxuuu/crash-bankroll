import {
  MAX_MAX_PAYOUT_RATIO_BPS,
  MAX_UNBONDING_SECONDS,
  MIN_MAX_PAYOUT_RATIO_BPS,
  MIN_UNBONDING_SECONDS,
  MAX_MULTIPLIER,
  payoutLamports,
  type BankrollState,
  type CashoutAcceptedMessage,
  type LiveBet,
  type RoundState,
  type ServerMessage,
  type TickState
} from "@crash/shared";

const MAX_U64 = (1n << 64n) - 1n;

type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as JsonRecord
    : null;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function nonNegativeSafeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function multiplierValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 100 && value <= MAX_MULTIPLIER
    ? value
    : undefined;
}

function u64Value(value: unknown): bigint | undefined {
  let result: bigint | undefined;
  if (typeof value === "bigint") {
    result = value;
  } else if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    result = BigInt(value);
  } else if (typeof value === "string" && /^\d+$/.test(value)) {
    try {
      result = BigInt(value);
    } catch {
      result = undefined;
    }
  }
  return result !== undefined && result >= 0n && result <= MAX_U64 ? result : undefined;
}

function isHex32(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-fA-F]{64}$/.test(value);
}

function roundValue(value: unknown): RoundState | null {
  const source = record(value);
  if (source === null) {
    return null;
  }
  const roundId = nonNegativeSafeInteger(source.roundId);
  const status = stringValue(source.status);
  const commitment = stringValue(source.commitment);
  const clientCommitment = stringValue(source.clientCommitment);
  const clientSeed = stringValue(source.clientSeed);
  const houseEdgeBps = nonNegativeSafeInteger(source.houseEdgeBps);
  const totalWagered = u64Value(source.totalWagered);
  const totalPayout = u64Value(source.totalPayout);
  const totalBets = nonNegativeSafeInteger(source.totalBets);
  const startAt = source.startAt === undefined ? undefined : nonNegativeSafeInteger(source.startAt);
  const crashAt = source.crashAt === undefined ? undefined : nonNegativeSafeInteger(source.crashAt);
  const revealedSeed = source.revealedSeed === undefined ? undefined : stringValue(source.revealedSeed);
  const crashMultiplier = source.crashMultiplier === undefined ? undefined : multiplierValue(source.crashMultiplier);
  const postCrash = status === "crashed" || status === "settled" || status === "voided";
  if (
    roundId === undefined ||
    !isRoundStatus(status) ||
    commitment === undefined ||
    !isHex32(commitment) ||
    clientCommitment === undefined ||
    !isHex32(clientCommitment) ||
    clientSeed === undefined ||
    !isHex32(clientSeed) ||
    houseEdgeBps === undefined ||
    houseEdgeBps < 1 ||
    houseEdgeBps > 2_000 ||
    totalWagered === undefined ||
    totalPayout === undefined ||
    totalBets === undefined ||
    (totalBets === 0 && (totalWagered !== 0n || totalPayout !== 0n)) ||
    (totalBets > 0 && totalWagered === 0n) ||
    (source.startAt !== undefined && startAt === undefined) ||
    (source.crashAt !== undefined && crashAt === undefined) ||
    (source.revealedSeed !== undefined && (revealedSeed === undefined || !isHex32(revealedSeed))) ||
    (source.crashMultiplier !== undefined && crashMultiplier === undefined) ||
    (!postCrash && (crashAt !== undefined || revealedSeed !== undefined || crashMultiplier !== undefined))
  ) {
    return null;
  }
  return {
    roundId,
    status,
    commitment,
    clientCommitment,
    clientSeed,
    houseEdgeBps,
    ...(revealedSeed === undefined ? {} : { revealedSeed }),
    ...(crashMultiplier === undefined ? {} : { crashMultiplier }),
    ...(startAt === undefined ? {} : { startAt }),
    ...(crashAt === undefined ? {} : { crashAt }),
    totalWagered,
    totalPayout,
    totalBets
  };
}

function tickValue(value: unknown): TickState | null {
  const source = record(value);
  if (source === null) {
    return null;
  }
  const roundId = nonNegativeSafeInteger(source.roundId);
  const status = stringValue(source.status);
  const elapsedMs = nonNegativeSafeInteger(source.elapsedMs);
  const multiplier = multiplierValue(source.multiplier);
  const serverTime = nonNegativeSafeInteger(source.serverTime);
  const bets = nonNegativeSafeInteger(source.bets);
  const totalWagered = u64Value(source.totalWagered);
  if (
    roundId === undefined ||
    (status !== "active" && status !== "crashed") ||
    elapsedMs === undefined ||
    multiplier === undefined ||
    serverTime === undefined ||
    bets === undefined ||
    totalWagered === undefined
  ) {
    return null;
  }
  return { roundId, status, elapsedMs, multiplier, serverTime, bets, totalWagered };
}

function betValue(value: unknown): LiveBet | null {
  const source = record(value);
  if (source === null) {
    return null;
  }
  const id = stringValue(source.id);
  const roundId = nonNegativeSafeInteger(source.roundId);
  const player = stringValue(source.player);
  const playerLabel = typeof source.playerLabel === "string" ? source.playerLabel : undefined;
  const amount = u64Value(source.amount);
  const claimed = source.claimed;
  const createdAt = nonNegativeSafeInteger(source.createdAt);
  const cashedOutMultiplier = source.cashedOutMultiplier === undefined ? undefined : multiplierValue(source.cashedOutMultiplier);
  const payout = source.payout === undefined ? undefined : u64Value(source.payout);
  if (
    id === undefined ||
    roundId === undefined ||
    player === undefined ||
    playerLabel === undefined ||
    amount === undefined ||
    amount <= 0n ||
    typeof claimed !== "boolean" ||
    createdAt === undefined ||
    (source.cashedOutMultiplier !== undefined && cashedOutMultiplier === undefined) ||
    (source.payout !== undefined && payout === undefined) ||
    (payout !== undefined && cashedOutMultiplier === undefined) ||
    (payout !== undefined && cashedOutMultiplier !== undefined && payout !== payoutLamports(amount, cashedOutMultiplier))
  ) {
    return null;
  }
  return {
    id,
    roundId,
    player,
    playerLabel,
    amount,
    ...(cashedOutMultiplier === undefined ? {} : { cashedOutMultiplier }),
    ...(payout === undefined ? {} : { payout }),
    claimed,
    createdAt
  };
}

function bankrollValue(value: unknown): BankrollState | null {
  const source = record(value);
  if (source === null) {
    return null;
  }
  const totalSolStaked = u64Value(source.totalSolStaked);
  const lpSupply = u64Value(source.lpSupply);
  const exchangeRate = source.exchangeRate;
  const activeProfitReserve = u64Value(source.activeProfitReserve);
  const queuedWithdrawals = u64Value(source.queuedWithdrawals);
  const paused = source.paused;
  const rawMaxPayoutRatioBps = source.maxPayoutRatioBps;
  const maxPayoutRatioBps =
    typeof rawMaxPayoutRatioBps === "number" &&
    Number.isSafeInteger(rawMaxPayoutRatioBps) &&
    rawMaxPayoutRatioBps >= MIN_MAX_PAYOUT_RATIO_BPS &&
    rawMaxPayoutRatioBps <= MAX_MAX_PAYOUT_RATIO_BPS
      ? rawMaxPayoutRatioBps
      : undefined;
  const rawUnbondingSeconds = source.unbondingSeconds;
  const unbondingSeconds =
    typeof rawUnbondingSeconds === "number" &&
    Number.isSafeInteger(rawUnbondingSeconds) &&
    rawUnbondingSeconds >= MIN_UNBONDING_SECONDS &&
    rawUnbondingSeconds <= MAX_UNBONDING_SECONDS
      ? rawUnbondingSeconds
      : undefined;
  if (
    totalSolStaked === undefined ||
    lpSupply === undefined ||
    typeof exchangeRate !== "number" ||
    !Number.isFinite(exchangeRate) ||
    exchangeRate <= 0 ||
    activeProfitReserve === undefined ||
    queuedWithdrawals === undefined ||
    typeof paused !== "boolean"
  ) {
    return null;
  }
  return {
    totalSolStaked,
    lpSupply,
    exchangeRate,
    activeProfitReserve,
    queuedWithdrawals,
    paused,
    ...(maxPayoutRatioBps === undefined ? {} : { maxPayoutRatioBps }),
    ...(unbondingSeconds === undefined ? {} : { unbondingSeconds })
  };
}

function isRoundStatus(value: string | undefined): value is RoundState["status"] {
  return (
    value === "waiting" ||
    value === "countdown" ||
    value === "active" ||
    value === "crashed" ||
    value === "settled" ||
    value === "voided"
  );
}

function cashoutAcceptedValue(value: unknown): CashoutAcceptedMessage | null {
  const source = record(value);
  if (source === null) {
    return null;
  }
  const requestId = stringValue(source.requestId);
  const bet = betValue(source.bet);
  return requestId === undefined || requestId.length > 128 || bet === null
    ? null
    : { type: "cashout_accepted", requestId, bet };
}

export function isTickTransitionValid(
  currentRoundId: number | null,
  currentElapsedMs: number | null,
  next: TickState
): boolean {
  if (currentRoundId !== null && next.roundId !== currentRoundId) {
    return false;
  }
  return currentElapsedMs === null || next.roundId !== currentRoundId || next.elapsedMs >= currentElapsedMs;
}

export function parseServerMessage(value: unknown): ServerMessage | null {
  const source = record(value);
  if (source === null) {
    return null;
  }
  const type = stringValue(source.type);
  switch (type) {
    case "hello": {
      const round = roundValue(source.round);
      const bankroll = bankrollValue(source.bankroll);
      const recentBets = Array.isArray(source.recentBets)
        ? source.recentBets.map(betValue).filter((bet): bet is LiveBet => bet !== null)
        : null;
      const serverTime = nonNegativeSafeInteger(source.serverTime);
      return round !== null && bankroll !== null && recentBets !== null && serverTime !== undefined
        ? { type, round, bankroll, recentBets, serverTime }
        : null;
    }
    case "tick": {
      const tick = tickValue(source.tick);
      return tick === null ? null : { type, tick };
    }
    case "round": {
      const round = roundValue(source.round);
      return round === null ? null : { type, round };
    }
    case "bet": {
      const bet = betValue(source.bet);
      return bet === null ? null : { type, bet };
    }
    case "cashout_accepted": {
      const accepted = cashoutAcceptedValue(source);
      return accepted;
    }
    case "bankroll": {
      const bankroll = bankrollValue(source.bankroll);
      return bankroll === null ? null : { type, bankroll };
    }
    case "pong": {
      const nonce = nonNegativeSafeInteger(source.nonce);
      const serverTime = nonNegativeSafeInteger(source.serverTime);
      return nonce === undefined || serverTime === undefined ? null : { type, nonce, serverTime };
    }
    case "error": {
      const code = stringValue(source.code);
      const message = stringValue(source.message);
      const requestId = source.requestId === undefined ? undefined : stringValue(source.requestId);
      return code === undefined || message === undefined || (source.requestId !== undefined && requestId === undefined)
        ? null
        : { type, code, message, ...(requestId === undefined ? {} : { requestId }) };
    }
    default:
      return null;
  }
}
