"use client";

import { useEffect, useState } from "react";
import { motion } from "framer-motion";
import { bytesToHex, INSTANT_CRASH_BPS, randomSeed, type RoundState } from "@crash/shared";
import { formatBps, formatMultiplier } from "@/lib/amounts";
import { verifyCrash, type VerificationResult } from "@/lib/verifier";

interface FairVerifierProps {
  readonly round: RoundState | null;
}

function randomSeedHex(): string {
  return bytesToHex(randomSeed());
}

export function FairVerifier({ round }: FairVerifierProps) {
  const [serverSeed, setServerSeed] = useState("");
  const [clientSeed, setClientSeed] = useState("");
  const [roundId, setRoundId] = useState("");
  const [houseEdge, setHouseEdge] = useState("200");
  const [expectedCommitment, setExpectedCommitment] = useState("");
  const [result, setResult] = useState<VerificationResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const clearResult = (): void => {
    setResult(null);
    setError(null);
  };

  useEffect(() => {
    if (round === null) {
      clearResult();
      setServerSeed("");
      setClientSeed("");
      setRoundId("");
      setExpectedCommitment("");
      setHouseEdge("200");
      return;
    }
    clearResult();
    setRoundId(String(round.roundId));
    setHouseEdge(String(round.houseEdgeBps));
    setClientSeed(round.clientSeed);
    setExpectedCommitment(round.commitment);
    setServerSeed(round.revealedSeed ?? "");
  }, [round, round?.roundId, round?.revealedSeed, round?.commitment, round?.clientCommitment, round?.clientSeed, round?.houseEdgeBps]);

  const submit = async (): Promise<void> => {
    setPending(true);
    setError(null);
    setResult(null);
    try {
      const next = await verifyCrash({
        serverSeedHex: serverSeed.trim(),
        clientSeedHex: clientSeed.trim(),
        roundId: roundId.trim(),
        houseEdgeBps: Number(houseEdge),
        expectedCommitmentHex: expectedCommitment.trim() || undefined,
        expectedClientCommitmentHex: round?.clientCommitment
      });
      setResult(next);
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : "Unable to verify this seed set");
    } finally {
      setPending(false);
    }
  };

  const mismatch = result?.commitmentMatches === false || result?.clientCommitmentMatches === false;

  return (
    <section className="fair-section" id="fair" aria-labelledby="fair-title">
      <div className="section-heading"><div><span className="eyebrow">Open cryptography / client-side proof</span><h2 id="fair-title">Provably fair verifier</h2></div><span className="data-note">SHA-256 + HMAC-SHA256</span></div>
      <div className="fair-layout">
        <div className="panel verifier-form">
          <div className="form-intro"><span className="intro-icon" aria-hidden="true">✦</span><p>Reveal a server seed after a round settles, then reproduce the exact shared crash derivation in your browser.</p></div>
          <label htmlFor="server-seed">Server seed hex<input id="server-seed" value={serverSeed} onChange={(event) => { setServerSeed(event.target.value); clearResult(); }} placeholder="64 hexadecimal characters" spellCheck={false} /></label>
          <label htmlFor="client-seed">Client seed hex<input id="client-seed" value={clientSeed} onChange={(event) => { setClientSeed(event.target.value); clearResult(); }} placeholder="64 hexadecimal characters" spellCheck={false} /></label>
          <div className="form-two-col"><label htmlFor="round-id">Round ID<input id="round-id" inputMode="numeric" value={roundId} onChange={(event) => { setRoundId(event.target.value); clearResult(); }} placeholder="0" /></label><label htmlFor="house-edge">House edge (bps)<input id="house-edge" inputMode="numeric" value={houseEdge} onChange={(event) => { setHouseEdge(event.target.value); clearResult(); }} placeholder="200" /></label></div>
          <label htmlFor="expected-commitment">Expected commitment hex <span className="optional-label">optional match check</span><input id="expected-commitment" value={expectedCommitment} onChange={(event) => { setExpectedCommitment(event.target.value); clearResult(); }} placeholder="64 hexadecimal characters" spellCheck={false} /></label>
          {error !== null ? <p className="form-feedback error" role="alert">{error}</p> : null}
          <button className="primary-button full-width" type="button" onClick={() => void submit()} disabled={pending}>{pending ? "Verifying…" : "Verify outcome"}</button>
          <button className="text-button" type="button" onClick={() => { clearResult(); setServerSeed(randomSeedHex()); setClientSeed(randomSeedHex()); }}>Generate sample inputs</button>
        </div>
        <motion.div className="panel verifier-result" layout>
          {result === null ? <div className="result-placeholder"><span className="result-orbit" aria-hidden="true"><span /></span><strong>Proof output will appear here</strong><span>Enter 32-byte seeds to calculate the digest and multiplier.</span></div> : <div className="proof-output"><div className="proof-heading"><div><span className="eyebrow">Independent result</span><h3>{mismatch ? "Invalid" : formatMultiplier(result.crashMultiplier)}</h3></div><span className={`proof-badge ${mismatch ? "mismatch" : result.instantCrash ? "instant" : "verified"}`}>{mismatch ? "Mismatch" : result.instantCrash ? "Instant crash" : "Derived"}</span></div><dl className="proof-list"><div><dt>HMAC digest</dt><dd>{result.digestHex}</dd></div><div><dt>SHA256 server commitment</dt><dd>{result.commitmentHex}</dd></div><div><dt>SHA256 client commitment</dt><dd>{result.clientCommitmentHex}</dd></div><div><dt>Random X</dt><dd>{result.randomX}</dd></div><div><dt>Random fraction</dt><dd>{result.randomFractionHex}</dd></div><div><dt>Server commitment</dt><dd>{result.commitmentMatches === null ? "Not checked" : result.commitmentMatches ? "Match confirmed" : "Mismatch"}</dd></div><div><dt>Client commitment</dt><dd>{result.clientCommitmentMatches === null ? "Not checked" : result.clientCommitmentMatches ? "Match confirmed" : "Mismatch"}</dd></div></dl><div className={`instant-note ${mismatch ? "mismatch-note" : ""}`}><strong>{formatBps(INSTANT_CRASH_BPS)} explicit instant-crash band</strong><span>A 1.00x result can also be produced by multiplier flooring. Only <code>instantCrash</code> identifies the explicit X &lt; 1% band.</span></div></div>}
        </motion.div>
      </div>
      <p className="section-note">A seed commitment proves that the revealed seed hashes to the earlier commitment. It does not, by itself, prove honest tick timing; the signed tick proof and settlement evidence are separate protocol checks.</p>
    </section>
  );
}
