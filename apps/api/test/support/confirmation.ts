import type { Connection } from "@solana/web3.js";

import { awaitSignatureConfirmation } from "../../src/transaction-confirmation.js";

// Hosted devnet rpcs regularly need longer than web3's 30 second default, and a
// timeout there says nothing about whether the transaction landed. Polling the
// signature keeps the test honest about what actually happened.
export const confirmSignature = async (
  connection: Connection,
  signature: string,
  timeoutMs = 120_000
): Promise<void> => {
  const outcome = await awaitSignatureConfirmation({
    fetchStatus: async (candidate) => {
      const { value } = await connection.getSignatureStatuses([candidate], {
        searchTransactionHistory: true
      });
      const status = value[0] ?? null;
      return status === null
        ? null
        : { err: status.err, confirmationStatus: status.confirmationStatus };
    },
    signature,
    target: "confirmed",
    deadlineMs: Date.now() + timeoutMs,
    now: () => Date.now(),
    sleep: async (milliseconds) => {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
    },
    pollIntervalMs: 2_000
  });
  if (outcome.outcome === "confirmed") {
    return;
  }
  if (outcome.outcome === "failed") {
    throw new Error(`transaction ${signature} failed: ${JSON.stringify(outcome.status?.err ?? null)}`);
  }
  throw new Error(
    `transaction ${signature} was not confirmed in ${timeoutMs}ms; check the signature before retrying`
  );
};
