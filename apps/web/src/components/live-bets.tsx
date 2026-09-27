"use client";

import { motion } from "framer-motion";
import { payoutLamports, type LiveBet, type TickState } from "@crash/shared";
import { formatLamports, formatMultiplier, formatSignedLamports } from "@/lib/amounts";

interface LiveBetsProps {
  readonly bets: readonly LiveBet[];
  readonly tick: TickState | null;
  readonly currentPlayer: string | null;
}

function sanitizePlayerLabel(label: string, fallback: string): string {
  const cleaned = label.normalize("NFKC").replace(/[^\p{L}\p{N} _.-]/gu, "").trim();
  const source = cleaned.length > 0 ? cleaned : `${fallback.slice(0, 6)}…`;
  return source.length > 20 ? `${source.slice(0, 19)}…` : source;
}

function betStatus(bet: LiveBet): string {
  if (bet.claimed) {
    return "Settled";
  }
  if (bet.cashedOutMultiplier !== undefined) {
    return "Cashed out";
  }
  return "In play";
}

function payoutForBet(bet: LiveBet, tick: TickState | null): bigint | undefined {
  if (bet.payout !== undefined) {
    return bet.payout;
  }
  const multiplier = bet.cashedOutMultiplier ?? (tick?.roundId === bet.roundId ? tick.multiplier : undefined);
  return multiplier !== undefined && multiplier >= 100 ? payoutLamports(bet.amount, multiplier) : undefined;
}

export function LiveBets({ bets, tick, currentPlayer }: LiveBetsProps) {
  return (
    <section className="panel live-bets-panel" aria-labelledby="live-bets-title">
      <div className="panel-heading">
        <div>
          <span className="eyebrow">Live ledger / sanitized labels</span>
          <h2 id="live-bets-title">Latest bets</h2>
        </div>
        <span className="count-badge">{bets.length} tracked</span>
      </div>
      {bets.length === 0 ? (
        <div className="empty-state">
          <span className="empty-orb" aria-hidden="true" />
          <strong>No bets in the live window</strong>
          <span>New player activity will appear here.</span>
        </div>
      ) : (
        <>
          <div className="bets-table-wrap">
            <table className="bets-table">
              <thead>
                <tr>
                  <th scope="col">Player</th>
                  <th scope="col">Amount</th>
                  <th scope="col">Multiplier</th>
                  <th scope="col">Profit / payout</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {bets.map((bet) => {
                  const currentMultiplier = bet.cashedOutMultiplier ?? (tick?.roundId === bet.roundId ? tick.multiplier : undefined);
                  const payout = payoutForBet(bet, tick);
                  const profit = payout === undefined ? undefined : payout - bet.amount;
                  const isCurrentPlayer = currentPlayer !== null && bet.player === currentPlayer;
                  return (
                    <motion.tr key={bet.id} layout initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.18 }}>
                      <td>
                        <span className={`player-cell ${isCurrentPlayer ? "you" : ""}`}>
                          <span className="player-avatar" aria-hidden="true">{sanitizePlayerLabel(bet.playerLabel, bet.player).slice(0, 1).toUpperCase()}</span>
                          <span>{sanitizePlayerLabel(bet.playerLabel, bet.player)}{isCurrentPlayer ? " · you" : ""}</span>
                        </span>
                      </td>
                      <td>{formatLamports(bet.amount)} SOL</td>
                      <td><strong>{formatMultiplier(currentMultiplier)}</strong></td>
                      <td>
                        {profit === undefined ? "In flight" : <span className={profit >= 0n ? "positive" : "negative"}>{formatSignedLamports(profit)} SOL</span>}
                        {payout !== undefined ? <small>{formatLamports(payout)} payout</small> : null}
                      </td>
                      <td><span className={`bet-status ${bet.claimed ? "settled" : bet.cashedOutMultiplier !== undefined ? "cashed" : "playing"}`}>{betStatus(bet)}</span></td>
                    </motion.tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="bets-cards" aria-label="Latest bets">
            {bets.map((bet) => {
              const currentMultiplier = bet.cashedOutMultiplier ?? (tick?.roundId === bet.roundId ? tick.multiplier : undefined);
              const payout = bet.payout ?? (currentMultiplier !== undefined ? payoutLamports(bet.amount, currentMultiplier) : undefined);
              const profit = payout === undefined ? undefined : payout - bet.amount;
              return (
                <motion.article key={bet.id} className="bet-card" layout initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}>
                  <div className="bet-card-top">
                    <span className="player-cell">
                      <span className="player-avatar" aria-hidden="true">{sanitizePlayerLabel(bet.playerLabel, bet.player).slice(0, 1).toUpperCase()}</span>
                      {sanitizePlayerLabel(bet.playerLabel, bet.player)}
                    </span>
                    <span className={`bet-status ${bet.claimed ? "settled" : bet.cashedOutMultiplier !== undefined ? "cashed" : "playing"}`}>{betStatus(bet)}</span>
                  </div>
                  <div className="bet-card-grid">
                    <span>Amount</span><strong>{formatLamports(bet.amount)} SOL</strong>
                    <span>Multiplier</span><strong>{formatMultiplier(currentMultiplier)}</strong>
                    <span>{profit === undefined ? "Payout" : "Profit"}</span><strong className={profit !== undefined && profit < 0n ? "negative" : "positive"}>{profit === undefined ? "In flight" : `${formatSignedLamports(profit)} SOL`}</strong>
                  </div>
                </motion.article>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
