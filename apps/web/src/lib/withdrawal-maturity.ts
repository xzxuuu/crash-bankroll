export interface WithdrawalMaturity {
  readonly claimable: boolean;
  readonly label: string;
}

export function withdrawalMaturity(
  unbondAtSeconds: number,
  nowSeconds: number
): WithdrawalMaturity {
  const remaining = Math.max(0, Math.floor(unbondAtSeconds - nowSeconds));
  if (remaining === 0) {
    return { claimable: true, label: "Claimable now" };
  }
  const days = Math.floor(remaining / 86_400);
  const hours = Math.floor((remaining % 86_400) / 3_600);
  const minutes = Math.floor((remaining % 3_600) / 60);
  const parts: string[] = [];
  if (days > 0) {
    parts.push(`${days}d`);
  }
  if (days > 0 || hours > 0) {
    parts.push(`${hours}h`);
  }
  parts.push(`${minutes}m`);
  return { claimable: false, label: `Claimable in ${parts.join(" ")}` };
}
