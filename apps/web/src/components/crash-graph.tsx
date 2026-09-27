"use client";

import { useEffect, useRef, useState } from "react";
import { curveMultiplier, ONE_X, type RoundState, type TickState } from "@crash/shared";
import { appendCrashPoint, appendGraphPoint, type GraphPoint } from "@/lib/graph-history";
import { useReducedMotion } from "framer-motion";

interface CrashGraphProps {
  readonly round: RoundState | null;
  readonly tick: TickState | null;
}

function drawScene(
  canvas: HTMLCanvasElement,
  history: readonly GraphPoint[],
  crashed: boolean,
  crashMultiplier: number,
  progress: number,
  reducedMotion: boolean
): void {
  const context = canvas.getContext("2d");
  if (context === null) {
    return;
  }
  const displayFont = getComputedStyle(canvas)
    .getPropertyValue("--font-display")
    .trim();
  const monoFont = getComputedStyle(canvas)
    .getPropertyValue("--font-mono")
    .trim();
  const face = (value: string, fallback: string): string =>
    value === "" || value.includes("var(") ? fallback : value;
  const bounds = canvas.getBoundingClientRect();
  const width = Math.max(1, bounds.width || 640);
  const height = Math.max(1, bounds.height || 390);
  const pixelRatio = Math.min(2, typeof window === "undefined" ? 1 : window.devicePixelRatio || 1);
  const targetWidth = Math.round(width * pixelRatio);
  const targetHeight = Math.round(height * pixelRatio);
  if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
    canvas.width = targetWidth;
    canvas.height = targetHeight;
  }
  context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
  context.clearRect(0, 0, width, height);

  const padding = { top: 30, right: 26, bottom: 38, left: 48 };
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;
  const maxElapsed = Math.max(1_000, ...history.map((point) => point.elapsedMs));
  const maxMultiplier = Math.max(1.25, crashMultiplier / 100, ...history.map((point) => point.multiplier / 100));
  const xFor = (elapsedMs: number): number => padding.left + (elapsedMs / maxElapsed) * plotWidth;
  const yFor = (multiplier: number): number => {
    const normalized = Math.log(Math.max(1, multiplier / ONE_X)) / Math.log(Math.max(1.01, maxMultiplier));
    return padding.top + plotHeight - normalized * plotHeight;
  };

  const background = context.createLinearGradient(0, 0, 0, height);
  background.addColorStop(0, "rgba(38, 18, 78, 0.92)");
  background.addColorStop(0.55, "rgba(16, 8, 38, 0.94)");
  background.addColorStop(1, "rgba(6, 3, 16, 0.98)");
  context.fillStyle = background;
  context.fillRect(0, 0, width, height);

  const horizon = context.createRadialGradient(width * 0.5, height, 0, width * 0.5, height, width * 0.72);
  horizon.addColorStop(0, "rgba(255, 61, 191, 0.16)");
  horizon.addColorStop(0.5, "rgba(157, 92, 255, 0.06)");
  horizon.addColorStop(1, "rgba(53, 242, 255, 0)");
  context.fillStyle = horizon;
  context.fillRect(0, 0, width, height);

  context.strokeStyle = "rgba(157, 92, 255, 0.16)";
  context.lineWidth = 1;
  for (let index = 0; index <= 4; index += 1) {
    const y = padding.top + (plotHeight / 4) * index;
    context.beginPath();
    context.moveTo(padding.left, y);
    context.lineTo(width - padding.right, y);
    context.stroke();
  }
  for (let index = 0; index <= 6; index += 1) {
    const x = padding.left + (plotWidth / 6) * index;
    context.beginPath();
    context.moveTo(x, padding.top);
    context.lineTo(x, height - padding.bottom);
    context.stroke();
  }

  context.fillStyle = "rgba(53, 242, 255, 0.55)";
  context.font = `500 10px ${face(monoFont, "ui-monospace, monospace")}`;
  context.textAlign = "right";
  for (let index = 0; index <= 4; index += 1) {
    const value = 1 + (maxMultiplier - 1) * (1 - index / 4);
    const y = padding.top + (plotHeight / 4) * index + 3;
    context.fillText(`${value.toFixed(2)}x`, padding.left - 10, y);
  }
  context.textAlign = "center";
  for (let index = 0; index <= 3; index += 1) {
    const value = (maxElapsed / 3) * index;
    const x = padding.left + (plotWidth / 3) * index;
    context.fillText(`${(value / 1_000).toFixed(1)}s`, x, height - 13);
  }

  context.save();
  context.setLineDash([4, 7]);
  context.strokeStyle = "rgba(53, 242, 255, 0.26)";
  context.lineWidth = 1.2;
  context.beginPath();
  for (let index = 0; index <= 80; index += 1) {
    const elapsedMs = (maxElapsed / 80) * index;
    const guideMultiplier = curveMultiplier(elapsedMs);
    const x = xFor(elapsedMs);
    const y = yFor(guideMultiplier);
    if (index === 0) {
      context.moveTo(x, y);
    } else {
      context.lineTo(x, y);
    }
  }
  context.stroke();
  context.restore();

  if (history.length > 0) {
    const fill = context.createLinearGradient(0, padding.top, 0, height - padding.bottom);
    fill.addColorStop(0, "rgba(255, 61, 191, 0.34)");
    fill.addColorStop(0.55, "rgba(157, 92, 255, 0.16)");
    fill.addColorStop(1, "rgba(53, 242, 255, 0.02)");
    context.beginPath();
    context.moveTo(xFor(history[0]!.elapsedMs), height - padding.bottom);
    for (let index = 0; index < history.length; index += 1) {
      const point = history[index]!;
      if (index === 0) {
        context.lineTo(xFor(point.elapsedMs), yFor(point.multiplier));
      } else {
        const previous = history[index - 1]!;
        const midpoint = (xFor(previous.elapsedMs) + xFor(point.elapsedMs)) / 2;
        context.lineTo(midpoint, yFor(previous.multiplier));
        context.quadraticCurveTo(midpoint, yFor((previous.multiplier + point.multiplier) / 2), xFor(point.elapsedMs), yFor(point.multiplier));
      }
    }
    context.lineTo(xFor(history.at(-1)!.elapsedMs), height - padding.bottom);
    context.closePath();
    context.fillStyle = fill;
    context.fill();

    context.beginPath();
    for (let index = 0; index < history.length; index += 1) {
      const point = history[index]!;
      const x = xFor(point.elapsedMs);
      const y = yFor(point.multiplier);
      if (index === 0) {
        context.moveTo(x, y);
      } else {
        const previous = history[index - 1]!;
        const midpoint = (xFor(previous.elapsedMs) + x) / 2;
        context.quadraticCurveTo(midpoint, yFor(previous.multiplier), x, y);
      }
    }
    context.strokeStyle = crashed ? "#ff2d6f" : "#35f2ff";
    context.lineWidth = 3;
    context.lineCap = "round";
    context.lineJoin = "round";
    context.shadowColor = crashed ? "rgba(255, 45, 111, 0.7)" : "rgba(53, 242, 255, 0.65)";
    context.shadowBlur = 18;
    context.stroke();
    context.shadowBlur = 0;

    const last = history.at(-1)!;
    const lastX = xFor(last.elapsedMs);
    const lastY = yFor(last.multiplier);
    context.strokeStyle = crashed ? "rgba(255, 45, 111, 0.3)" : "rgba(53, 242, 255, 0.28)";
    context.lineWidth = 10;
    context.beginPath();
    context.moveTo(Math.max(padding.left, lastX - 76), lastY);
    context.lineTo(lastX, lastY);
    context.stroke();
    context.fillStyle = crashed ? "#ff2d6f" : "#35f2ff";
    context.shadowColor = crashed ? "rgba(255, 45, 111, 0.8)" : "rgba(53, 242, 255, 0.8)";
    context.shadowBlur = 20;
    context.beginPath();
    context.arc(lastX, lastY, crashed ? 7 : 5, 0, Math.PI * 2);
    context.fill();
    context.shadowBlur = 0;

    if (!reducedMotion) {
      const angle = Math.atan2(lastY - yFor(history.at(-2)?.multiplier ?? ONE_X), Math.max(1, lastX - xFor(history.at(-2)?.elapsedMs ?? 0)));
      context.save();
      context.translate(lastX, lastY);
      context.rotate(angle);
      context.fillStyle = crashed ? "#ff2d6f" : "#eafcff";
      context.beginPath();
      context.moveTo(13, 0);
      context.lineTo(-7, -6);
      context.lineTo(-4, 0);
      context.lineTo(-7, 6);
      context.closePath();
      context.fill();
      if (!crashed) {
        context.fillStyle = "rgba(255, 61, 191, 0.85)";
        context.beginPath();
        context.moveTo(-4, 2);
        context.lineTo(-20, 0);
        context.lineTo(-4, -2);
        context.closePath();
        context.fill();
      }
      context.restore();
    }
  }

  if (crashed && !reducedMotion) {
    const originX = xFor(history.at(-1)?.elapsedMs ?? 0);
    const originY = yFor(crashed ? crashMultiplier : ONE_X);
    for (let index = 0; index < 18; index += 1) {
      const angle = (Math.PI * 2 * index) / 18;
      const distance = 12 + ((index * 17) % 38) * progress;
      const opacity = Math.max(0, 1 - progress);
      context.fillStyle = `rgba(255, 45, 111, ${opacity * 0.9})`;
      context.beginPath();
      context.arc(originX + Math.cos(angle) * distance, originY + Math.sin(angle) * distance, 1.5 + (index % 3), 0, Math.PI * 2);
      context.fill();
    }
  }

  if (crashed) {
    context.fillStyle = "rgba(255, 45, 111, 0.07)";
    context.fillRect(0, 0, width, height);
    context.fillStyle = "#ff2d6f";
    context.font = `700 12px ${face(displayFont, "ui-monospace, monospace")}`;
    context.textAlign = "right";
    context.shadowColor = "rgba(255, 45, 111, 0.8)";
    context.shadowBlur = 16;
    context.fillText("CRASH", width - padding.right, padding.top + 4);
    context.shadowBlur = 0;
  }
}

export function CrashGraph({ round, tick }: CrashGraphProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [history, setHistory] = useState<GraphPoint[]>([]);
  const [crashProgress, setCrashProgress] = useState(0);
  const reducedMotion = useReducedMotion() ?? false;
  const roundId = round?.roundId ?? tick?.roundId ?? null;
  const crashed = round?.status === "crashed" || (round?.status === "settled" && round.crashMultiplier !== undefined) || tick?.status === "crashed";
  const crashMultiplier = round?.crashMultiplier ?? tick?.multiplier ?? ONE_X;

  useEffect(() => {
    setHistory((current) => {
      if (current.length > 0 && current[0]?.roundId !== roundId) {
        return [];
      }
      if (tick === null) {
        if (round?.crashMultiplier === undefined || !crashed) {
          return current;
        }
        const elapsedMs = round.startAt !== undefined && round.crashAt !== undefined
          ? Math.max(0, round.crashAt - round.startAt)
          : 0;
        const base = current.length > 0 && current[0]?.roundId !== roundId ? [] : current;
        return appendCrashPoint(base, roundId, elapsedMs, round.crashMultiplier);
      }
      return appendGraphPoint(current, roundId, {
        elapsedMs: tick.elapsedMs,
        multiplier: tick.multiplier
      });
    });
  }, [crashed, round?.crashAt, round?.crashMultiplier, round?.startAt, roundId, tick]);

  useEffect(() => {
    if (!crashed) {
      setCrashProgress(0);
      return;
    }
    if (reducedMotion) {
      setCrashProgress(1);
      return;
    }
    let frame = 0;
    const start = performance.now();
    const animate = (now: number): void => {
      const progress = Math.min(1, (now - start) / 900);
      setCrashProgress(progress);
      if (progress < 1) {
        frame = requestAnimationFrame(animate);
      }
    };
    frame = requestAnimationFrame(animate);
    return () => cancelAnimationFrame(frame);
  }, [crashed, reducedMotion]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) {
      return;
    }
    const render = (): void => drawScene(canvas, history, crashed, crashMultiplier, crashProgress, reducedMotion);
    render();
    const observer = new ResizeObserver(render);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [history, crashed, crashMultiplier, crashProgress, reducedMotion]);

  const accessibleMultiplier: number | null = crashed
    ? crashMultiplier / 100
    : tick === null
      ? null
      : tick.multiplier / 100;
  const formattedMultiplier = accessibleMultiplier === null ? "—" : `${accessibleMultiplier.toFixed(2)}x`;
  const statusText = crashed
    ? `Crashed at ${formattedMultiplier}${crashMultiplier === ONE_X ? " instant crash" : ""}`
    : tick?.status === "active"
      ? `Live multiplier ${formattedMultiplier}`
      : round?.status === "countdown" || round?.status === "waiting"
        ? "Next round is preparing"
        : "Waiting for the live feed";

  return (
    <section className="graph-card panel" aria-labelledby="graph-title">
      <div className="panel-heading graph-heading">
        <div>
          <span className="eyebrow">Live curve / {roundId === null ? "waiting" : `round ${roundId}`}</span>
          <h2 id="graph-title">Orbit curve</h2>
        </div>
        <div className={`multiplier-readout ${crashed ? "crashed" : ""}`} aria-live="polite">
          <span>{crashed ? "FINAL" : "MULTIPLIER"}</span>
          <strong>{formattedMultiplier}</strong>
        </div>
      </div>
      <div className="graph-stage">
        <canvas ref={canvasRef} className="crash-canvas" role="img" aria-label={`Crash game graph. ${statusText}`} />
        <div className="graph-corner-label">{tick === null ? "AWAITING TICKS" : "LIVE / 20Hz feed"}</div>
      </div>
      <div className="graph-caption">
        <span className={`graph-status ${crashed ? "danger" : ""}`} role="status">{statusText}</span>
        <span>Curve guide is illustrative; ticks are server-driven.</span>
      </div>
    </section>
  );
}
