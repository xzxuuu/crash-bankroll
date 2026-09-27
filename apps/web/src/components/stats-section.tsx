"use client";

import { motion } from "framer-motion";
import type { BankrollState, RoundState } from "@crash/shared";
import { formatBps, formatLamports } from "@/lib/amounts";

interface StatsSectionProps {
  readonly round: RoundState | null;
  readonly bankroll: BankrollState | null;
}

interface StatCardProps {
  readonly label: string;
  readonly value: string;
  readonly detail: string;
  readonly accent?: "lime" | "blue" | "red";
}

function StatCard({ label, value, detail, accent = "blue" }: StatCardProps) {
  return (
    <motion.div className={`stat-card ${accent}`} whileHover={{ y: -3 }} transition={{ duration: 0.18 }}>
      <span>{label}</span>
      <strong>{value}</strong>
      <small>{detail}</small>
    </motion.div>
  );
}

export function StatsSection({ round, bankroll }: StatsSectionProps) {
  const wagered = round?.totalWagered;
  const payout = round?.totalPayout;
  return (
    <section className="stats-section" id="stats" aria-labelledby="stats-title">
      <div className="section-heading">
        <div>
          <span className="eyebrow">Transparent telemetry</span>
          <h2 id="stats-title">Protocol stats</h2>
        </div>
        <span className="data-note">{round === null ? "Waiting for aggregate feed" : "Current round snapshot"}</span>
      </div>
      <div className="stats-grid">
        <StatCard label="Rounds" value="0" detail="Aggregate count not supplied" accent="blue" />
        <StatCard label="Wagered" value={wagered === undefined ? "0 SOL" : `${formatLamports(wagered)} SOL`} detail="Current round total" accent="lime" />
        <StatCard label="Payout" value={payout === undefined ? "0 SOL" : `${formatLamports(payout)} SOL`} detail="Current round total" accent="blue" />
        <StatCard label="Bankroll change" value="—" detail={bankroll === null ? "No bankroll snapshot" : "No historical change snapshot"} accent="red" />
        <StatCard label="House edge" value={formatBps(round?.houseEdgeBps)} detail="Applied to this round" accent="lime" />
      </div>
      <p className="section-note">No historical totals are fabricated when the API has not supplied an aggregate snapshot.</p>
    </section>
  );
}
