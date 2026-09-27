export type ConfirmationTarget = "processed" | "confirmed" | "finalized";

export type SignatureStatus = {
  readonly err: unknown;
  readonly confirmationStatus: string | null | undefined;
};

export type ConfirmationOutcome = "confirmed" | "failed" | "unknown";

const CONFIRMATION_RANK: Readonly<Record<ConfirmationTarget, number>> = {
  processed: 0,
  confirmed: 1,
  finalized: 2
};

const rankOf = (status: string | null | undefined): number => {
  if (status === "finalized") {
    return CONFIRMATION_RANK.finalized;
  }
  if (status === "confirmed") {
    return CONFIRMATION_RANK.confirmed;
  }
  if (status === "processed") {
    return CONFIRMATION_RANK.processed;
  }
  return -1;
};

export const hasReachedCommitment = (
  status: string | null | undefined,
  target: ConfirmationTarget
): boolean => rankOf(status ?? null) >= CONFIRMATION_RANK[target];

export async function awaitSignatureConfirmation(input: {
  readonly fetchStatus: (signature: string) => Promise<SignatureStatus | null>;
  readonly signature: string;
  readonly target: ConfirmationTarget;
  readonly deadlineMs: number;
  readonly now: () => number;
  readonly sleep: (milliseconds: number) => Promise<void>;
  readonly pollIntervalMs: number;
}): Promise<{ readonly outcome: ConfirmationOutcome; readonly status: SignatureStatus | null }> {
  let last: SignatureStatus | null = null;
  while (input.now() < input.deadlineMs) {
    const status = await input.fetchStatus(input.signature);
    if (status !== null) {
      last = status;
      if (status.err !== null && status.err !== undefined) {
        return { outcome: "failed", status };
      }
      if (hasReachedCommitment(status.confirmationStatus, input.target)) {
        return { outcome: "confirmed", status };
      }
    }
    await input.sleep(input.pollIntervalMs);
  }
  return { outcome: last === null || last.err === null || last.err === undefined ? "unknown" : "failed", status: last };
}
