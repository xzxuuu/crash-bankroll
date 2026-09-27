export interface GraphPoint {
  readonly roundId: number | null;
  readonly elapsedMs: number;
  readonly multiplier: number;
}

export function appendGraphPoint(
  history: readonly GraphPoint[],
  roundId: number | null,
  point: Omit<GraphPoint, "roundId">,
  maxPoints = 180
): GraphPoint[] {
  if (roundId === null) {
    return [...history];
  }
  if (history.length > 0 && history[0]?.roundId !== roundId) {
    return [];
  }
  const previous = history.at(-1);
  if (previous?.elapsedMs === point.elapsedMs && previous.multiplier === point.multiplier) {
    return [...history];
  }
  return [...history, { roundId, ...point }].slice(-maxPoints);
}

export function appendCrashPoint(
  history: readonly GraphPoint[],
  roundId: number | null,
  elapsedMs: number,
  multiplier: number
): GraphPoint[] {
  return appendGraphPoint(history, roundId, { elapsedMs, multiplier });
}
