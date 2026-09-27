import { MAX_MULTIPLIER } from "@crash/shared";

const LAMPORT_SCALE = 1_000_000_000n;
const MULTIPLIER_SCALE = 100;

export function parseSolAmount(value: string): bigint | null {
  const normalized = value.trim();
  if (!/^\d*(?:\.\d*)?$/.test(normalized)) {
    return null;
  }
  const [wholeText = "", fractionText = ""] = normalized.split(".");
  if (wholeText.length === 0 && fractionText.length === 0) {
    return null;
  }
  if (fractionText.length > 9) {
    return null;
  }
  const whole = wholeText === "" ? 0n : BigInt(wholeText);
  const fraction = fractionText === ""
    ? 0n
    : BigInt(fractionText.padEnd(9, "0"));
  return whole * LAMPORT_SCALE + fraction;
}

export function parseMultiplier(value: string): number | null {
  const normalized = value.trim();
  if (!/^\d+(?:\.\d{0,2})?$/.test(normalized)) {
    return null;
  }
  const [wholeText = "0", fractionText = ""] = normalized.split(".");
  const whole = BigInt(wholeText);
  const fraction = BigInt(fractionText.padEnd(2, "0") || "0");
  const result = whole * BigInt(MULTIPLIER_SCALE) + fraction;
  if (
    result < BigInt(MULTIPLIER_SCALE) ||
    result > BigInt(MAX_MULTIPLIER)
  ) {
    return null;
  }
  return Number(result);
}

export function formatLamports(value: bigint, fractionDigits = 4): string {
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const whole = absolute / LAMPORT_SCALE;
  const fraction = (absolute % LAMPORT_SCALE).toString().padStart(9, "0");
  const visibleFraction = fraction.slice(0, Math.max(0, Math.min(9, fractionDigits)));
  const groupedWhole = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const sign = negative ? "−" : "";
  const visible = visibleFraction.length > 0 ? `.${visibleFraction}` : "";
  return `${sign}${groupedWhole}${visible}`;
}

export function formatSol(value: bigint, fractionDigits = 4): string {
  return formatLamports(value, fractionDigits);
}

export function formatSignedLamports(value: bigint, fractionDigits = 4): string {
  return value < 0n ? `−${formatLamports(-value, fractionDigits)}` : `+${formatLamports(value, fractionDigits)}`;
}

export function formatMultiplier(value: number | undefined, fractionDigits = 2): string {
  if (value === undefined || !Number.isFinite(value)) {
    return "—";
  }
  const divisor = 10 ** fractionDigits;
  const rounded = Math.round(value * divisor) / divisor;
  return `${rounded.toFixed(fractionDigits)}x`;
}

export function formatBps(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) {
    return "—";
  }
  return `${(value / 100).toFixed(2)}%`;
}
