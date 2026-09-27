import { EventEmitter } from "node:events";

import { bytesToHex, seedCommitment, type ServerMessage } from "@crash/shared";
import { describe, expect, it } from "vitest";
import { WebSocket } from "ws";

import { loadConfig, type AppConfig } from "../src/config.js";
import { buildServer } from "../src/server.js";
import type { CrashEngine } from "../src/engine.js";
import { WebSocketHub } from "../src/websocket.js";
import { createSmallSeedChain } from "../src/seed-chain.js";
import { MockGateway } from "../src/mock-gateway.js";
import { MemoryPersistence } from "../src/persistence.js";
import { MemoryReplayProtection } from "../src/replay.js";
import type { Clock, Scheduler, TimerHandle } from "../src/types.js";

class TestClock implements Clock {
  public nowValue = 1_700_000_000_000;
  public monotonicValue = 0;

  public now(): number {
    return this.nowValue;
  }

  public monotonicNow(): number {
    return this.monotonicValue;
  }
}

class TestScheduler implements Scheduler {
  private callback: (() => void) | undefined;

  public setTimeout(callback: () => void, _delayMs: number): TimerHandle {
    this.callback = callback;
    return 1;
  }

  public clearTimeout(_handle: TimerHandle): void {
    this.callback = undefined;
  }

  public async runNext(): Promise<void> {
    const callback = this.callback;
    this.callback = undefined;
    callback?.();
    for (let index = 0; index < 32; index += 1) {
      await Promise.resolve();
    }
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  }
}

class FakeSocket extends EventEmitter {
  public readyState: number = WebSocket.OPEN;
  public bufferedAmount = 0;
  public readonly sent: string[] = [];

  public send(data: string): void {
    this.sent.push(data);
  }

  public close(): void {
    this.readyState = WebSocket.CLOSED;
  }

  public terminate(): void {
    this.readyState = WebSocket.CLOSED;
  }
}

function config(): AppConfig {
  return loadConfig({
    CHAIN_MODE: "mock",
    NODE_ENV: "test",
    API_PORT: "8080",
    SEED_CHAIN_DEPTH: "2",
    COUNTDOWN_MS: "0",
    ROUND_TICK_MS: "50",
    SETTLEMENT_MS: "1000"
  });
}

async function flushAsync(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await Promise.resolve();
  }
}

function fakeEngine(): {
  engine: CrashEngine;
  emit: (message: ServerMessage) => void;
} {
  const listeners = new Set<(message: ServerMessage) => void>();
  const engine = {
    subscribe(listener: (message: ServerMessage) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    serverTime: () => 1_700_000_000_000,
    async getSnapshot() {
      return {
        round: {
          roundId: 0,
          status: "countdown" as const,
          commitment: "00".repeat(32),
          clientSeed: "00".repeat(32),
          houseEdgeBps: 200,
          startAt: 1_700_000_005_000,
          totalWagered: 0n,
          totalPayout: 0n,
          totalBets: 0
        },
        bankroll: {
          totalSolStaked: 0n,
          lpSupply: 0n,
          exchangeRate: 1,
          activeProfitReserve: 0n,
          queuedWithdrawals: 0n,
          paused: false
        },
        recentBets: [],
        serverTime: 1_700_000_000_000
      };
    },
    async processCashout() {
      return {
        ok: true as const,
        bet: {
          id: "bet-1",
          roundId: 0,
          player: "11111111111111111111111111111111",
          playerLabel: "1111…1111",
          amount: 1_000_000n,
          claimed: true,
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000
        }
      };
    }
  } as unknown as CrashEngine;
  return {
    engine,
    emit: (message) => {
      for (const listener of listeners) {
        listener(message);
      }
    }
  };
}

const silentLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined
};

describe("HTTP API", () => {
  it("serves health, verification, and mock betting routes without external services", async () => {
    const appConfig = config();
    const chain = await createSmallSeedChain(
      2,
      Uint8Array.from({ length: 32 }, (_, index) => index + 1)
    );
    const clock = new TestClock();
    const scheduler = new TestScheduler();
    const runtime = await buildServer({
      config: appConfig,
      seedChain: chain,
      gateway: new MockGateway({
        now: () => clock.now(),
        houseEdgeBps: 333,
        initialBalance: 5_000n,
        initialLpSupply: 10_000n,
        clientSeedFactory: () => Uint8Array.from({ length: 32 }, (_, index) => index === 31 ? 1 : 0)
      }),
      persistence: new MemoryPersistence(),
      replay: new MemoryReplayProtection(),
      clock,
      scheduler
    });
    try {
      const health = await runtime.app.inject({ method: "GET", url: "/health" });
      expect(health.statusCode).toBe(200);
      const healthJson = JSON.parse(health.body) as {
        mode: string;
        status: string;
        chain?: { inSync: boolean; hasActiveRound: boolean; nextRoundId: number };
      };
      expect(healthJson.mode).toBe("mock");
      expect(healthJson.status).toBe("ok");
      expect(healthJson.chain?.inSync).toBe(true);
      expect(healthJson.chain?.nextRoundId).toBeGreaterThanOrEqual(0);

      const status = await runtime.app.inject({ method: "GET", url: "/api/v1/status" });
      expect(status.statusCode).toBe(200);
      const statusJson = JSON.parse(status.body) as {
        status: { problems: string[]; chain: { inSync: boolean }; dueCashouts: number };
      };
      expect(statusJson.status.problems).toEqual([]);
      expect(statusJson.status.chain.inSync).toBe(true);
      expect(statusJson.status.dueCashouts).toBe(0);

      const ready = await runtime.app.inject({ method: "GET", url: "/ready" });
      expect(ready.statusCode).toBe(200);
      const readyJson = JSON.parse(ready.body) as { status: string };
      expect(readyJson.status).toBe("ready");

      const bankroll = await runtime.app.inject({ method: "GET", url: "/api/v1/bankroll" });
      expect(bankroll.statusCode).toBe(200);
      expect(JSON.parse(bankroll.body)).toMatchObject({
        bankroll: {
          totalSolStaked: "5000",
          lpSupply: "10000",
          exchangeRate: 0.5
        }
      });
      const preCrashRound = await runtime.app.inject({ method: "GET", url: "/api/v1/round" });
      const preCrashBody = JSON.parse(preCrashRound.body) as { round: Record<string, unknown> };
      expect(preCrashBody.round).not.toHaveProperty("crashAt");
      expect(preCrashBody.round).not.toHaveProperty("crashMultiplier");
      expect(preCrashBody.round).not.toHaveProperty("revealedSeed");

      const serverSeed = chain.get(0);
      const clientSeed = new Uint8Array(32).fill(1);
      const commitment = await seedCommitment(serverSeed);
      const verify = await runtime.app.inject({
        method: "POST",
        url: "/api/v1/verify",
        payload: {
          roundId: 0,
          serverSeedHex: bytesToHex(serverSeed),
          clientSeedHex: bytesToHex(clientSeed),
          commitmentHex: bytesToHex(commitment)
        }
      });
      expect(verify.statusCode).toBe(200);
      const verifyJson = JSON.parse(verify.body) as { valid: boolean };
      expect(verifyJson.valid).toBe(true);

      await scheduler.runNext();
      const bet = await runtime.app.inject({
        method: "POST",
        url: "/api/v1/mock/bet",
        payload: {
          player: "11111111111111111111111111111111",
          amountLamports: "1000000"
        }
      });
      expect(bet.statusCode).toBe(201);
      const betJson = JSON.parse(bet.body) as { bet: { player: string } };
      expect(betJson.bet.player).toBe("11111111111111111111111111111111");
    } finally {
      await runtime.close();
    }
  });
});

describe("WebSocketHub", () => {
  it("acknowledges a successful cashout with its requestId", async () => {
    const { engine } = fakeEngine();
    const hub = new WebSocketHub(engine, config(), silentLogger);
    const socket = new FakeSocket();
    hub.add(socket as unknown as WebSocket);
    await flushAsync();
    socket.sent.length = 0;
    socket.emit("message", Buffer.from(JSON.stringify({
      type: "cashout_request",
      requestId: "req-1",
      roundId: 0,
      player: "11111111111111111111111111111111",
      multiplier: 100,
      issuedAt: 1_700_000_000_000,
      nonce: "nonce-123456",
      signature: "11111111111111111111111111111111111111111111111111111111111111111111111111111111"
    })), false);
    await flushAsync();
    expect(socket.sent).toHaveLength(1);
    const acknowledgement = JSON.parse(socket.sent[0]!) as { bet: Record<string, unknown> };
    expect(acknowledgement).toMatchObject({
      type: "cashout_accepted",
      requestId: "req-1"
    });
    expect(acknowledgement.bet).not.toHaveProperty("updatedAt");
    await hub.close();
  });

  it("drops non-critical broadcasts when the socket buffer is saturated", async () => {
    const { engine } = fakeEngine();
    const hubConfig = loadConfig({
      CHAIN_MODE: "mock",
      NODE_ENV: "test",
      SEED_CHAIN_DEPTH: "2",
      COUNTDOWN_MS: "0",
      ROUND_TICK_MS: "50",
      SETTLEMENT_MS: "1000",
      WS_MAX_BUFFERED_BYTES: "10"
    });
    const hub = new WebSocketHub(engine, hubConfig, silentLogger);
    const socket = new FakeSocket();
    hub.add(socket as unknown as WebSocket);
    await flushAsync();
    socket.sent.length = 0;
    socket.bufferedAmount = 11;
    hub.broadcast({
      type: "tick",
      tick: {
        roundId: 0,
        status: "active",
        elapsedMs: 0,
        multiplier: 100,
        serverTime: 1_700_000_000_000,
        bets: 0,
        totalWagered: 0n
      }
    });
    expect(socket.sent).toHaveLength(0);
    await hub.close();
  });
});
