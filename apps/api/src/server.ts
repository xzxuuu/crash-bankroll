import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest
} from "fastify";
import pino, { type Logger } from "pino";
import { z } from "zod";

import {
  bytesToHex,
  crashTimeMs,
  deriveCrash,
  hexToBytes,
  seedCommitment
} from "@crash/shared";

import { loadConfig, loadDotEnv, type AppConfig } from "./config.js";
import { EngineLeaseUnavailableError, tryAcquireEngineLease } from "./engine-lease.js";
import { CrashEngine, EngineError, createSystemClock } from "./engine.js";
import { MockGateway } from "./mock-gateway.js";
import { MemoryPersistence } from "./persistence.js";
import { MemoryReplayProtection } from "./replay.js";
import {
  parseBetsQuery,
  parseWithdrawalQuery,
  parseMockBetBody,
  parseVerifyBody
} from "./protocol.js";
import { PostgresPersistence } from "./postgres-persistence.js";
import { RedisReplayProtection } from "./redis.js";
import { FixedWindowRateLimiter } from "./rate-limit.js";
import { SeedChain, readTerminalSeed } from "./seed-chain.js";
import { serializeJson } from "./serialization.js";
import { SolanaGateway } from "./solana-gateway.js";
import type {
  ChainGateway,
  Clock,
  EngineOptions,
  LoggerLike,
  Persistence,
  ReplayProtection,
  Scheduler,
  SeedChainLike
} from "./types.js";
import { WebSocketHub } from "./websocket.js";

export interface BuildServerOptions {
  readonly config?: AppConfig;
  readonly gateway?: ChainGateway;
  readonly persistence?: Persistence;
  readonly replay?: ReplayProtection;
  readonly seedChain?: SeedChainLike;
  readonly clock?: Clock;
  readonly scheduler?: Scheduler;
  readonly logger?: Logger;
}

export interface ServerRuntime {
  readonly app: FastifyInstance;
  readonly engine: CrashEngine;
  readonly config: AppConfig;
  close(): Promise<void>;
}

export async function buildServer(options: BuildServerOptions = {}): Promise<ServerRuntime> {
  if (options.config === undefined) {
    loadDotEnv();
  }
  const config = options.config ?? loadConfig();
  const pinoLogger = options.logger ?? pino({ level: process.env.LOG_LEVEL ?? "info" });
  const app = Fastify({
    loggerInstance: pinoLogger,
    bodyLimit: 1_024 * 1_024
  });
  const clock = options.clock ?? createSystemClock();
  const engineLogger = toLoggerLike(app.log);
  const engineLease =
    config.CHAIN_MODE === "anchor" && config.ENGINE_LEASE_ENABLED
      ? await tryAcquireEngineLease({
          connectionString: config.DATABASE_URL,
          leaseKey: config.ENGINE_LEASE_KEY
        })
      : undefined;
  if (
    config.CHAIN_MODE === "anchor" &&
    config.ENGINE_LEASE_ENABLED &&
    engineLease === undefined
  ) {
    await app.close();
    throw new EngineLeaseUnavailableError();
  }
  const gateway = options.gateway ?? createGateway(config, clock, engineLogger);
  const persistence = options.persistence ?? createPersistence(config);
  const replay = options.replay ?? createReplay(config, engineLogger);
  const seedChain = options.seedChain ?? await createSeedChain(config, engineLogger);
  const engineOptions: EngineOptions = {
    config,
    gateway,
    persistence,
    replay,
    seedChain,
    clock,
    ...(options.scheduler === undefined ? {} : { scheduler: options.scheduler }),
    // Readiness has to be able to tell that this instance no longer owns the pool, which
    // it can only do if it can ask about the lease it was given.
    ...(engineLease === undefined ? {} : { isLeaseHeld: engineLease.isHeld }),
    logger: engineLogger
  };
  const engine = new CrashEngine(engineOptions);
  const hub = new WebSocketHub(engine, config, engineLogger);
  const rateLimiter = new FixedWindowRateLimiter(
    config.RATE_LIMIT_WINDOW_MS,
    config.RATE_LIMIT_MAX
  );

  await app.register(cors, {
    origin: parseOrigins(config.WEB_ORIGIN),
    credentials: true
  });
  await app.register(websocket, {
    options: {
      maxPayload: 64 * 1_024
    }
  });

  app.addHook("onRequest", async (request, reply) => {
    const address = request.ip || request.socket.remoteAddress || "unknown";
    const decision = rateLimiter.check(address, Date.now());
    if (!decision.allowed) {
      reply.header("retry-after", String(Math.ceil(decision.retryAfterMs / 1_000)));
      await reply.send(serializeJson({
        error: {
          code: "RATE_LIMITED",
          message: "Too many requests"
        }
      }));
      return;
    }
  });
  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("x-frame-options", "DENY");
    reply.header("referrer-policy", "no-referrer");
    reply.header("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
    return payload;
  });

  app.get("/health", async (_request, reply) => {
    const chain = await engine.getChainSync().catch(() => undefined);
    const degraded = engine.currentPhase === "error" || chain?.inSync === false;
    return sendSerialized(reply, {
      status: degraded ? "degraded" : "ok",
      mode: config.CHAIN_MODE,
      phase: engine.currentPhase,
      seedChainDepth: seedChain.depth,
      serverTime: engine.serverTime(),
      ...(chain === undefined ? {} : { chain })
    });
  });

  app.get("/api/v1/round", async (_request, reply) => {
    const round = engine.currentRoundState;
    if (round === undefined) {
      return reply.code(503).send(serializeJson({ error: { code: "ROUND_UNAVAILABLE", message: "Round is not ready" } }));
    }
    return sendSerialized(reply, { round, serverTime: engine.serverTime() });
  });

  app.get("/api/v1/bets", async (request, reply) => {
    const query = parseBetsQuery(request.query);
    const bets = await persistence.listBets(query.roundId, query.limit);
    return sendSerialized(reply, { bets });
  });

  app.get("/api/v1/status", async (_request, reply) =>
    sendSerialized(reply, { status: await engine.getOperationalStatus() })
  );

  app.get("/ready", async (_request, reply) => {
    const status = await engine.getOperationalStatus();
    if (status.problems.length > 0) {
      return reply
        .code(503)
        .send(serializeJson({ status: "not_ready", problems: status.problems }));
    }
    return sendSerialized(reply, {
      status: "ready",
      phase: status.phase,
      roundId: status.roundId
    });
  });

  app.get("/api/v1/withdrawal", async (request, reply) => {
    const { player } = parseWithdrawalQuery(request.query);
    const read = await gateway.getWithdrawalRequest?.({ player });
    return sendSerialized(reply, {
      withdrawal: read ?? { player, pending: false }
    });
  });

  app.get("/api/v1/bankroll", async (_request, reply) =>
    sendSerialized(reply, { bankroll: await engine.getBankrollState() })
  );

  app.get("/api/v1/stats", async (_request, reply) =>
    sendSerialized(reply, { stats: await persistence.getStats() })
  );

  app.post("/api/v1/verify", async (request, reply) => {
    const body = parseVerifyBody(request.body);
    const serverSeed = hexToBytes(body.serverSeedHex);
    const clientSeed = hexToBytes(body.clientSeedHex);
    const houseEdgeBps = body.houseEdgeBps ?? config.HOUSE_EDGE_BPS;
    const commitment = await seedCommitment(serverSeed);
    const derivation = await deriveCrash({
      serverSeed,
      clientSeed,
      roundId: body.roundId,
      houseEdgeBps
    });
    const commitmentHex = bytesToHex(commitment);
    const valid = body.commitmentHex !== undefined &&
      body.commitmentHex.toLowerCase() === commitmentHex;
    return sendSerialized(reply, {
      valid,
      commitment: commitmentHex,
      digest: bytesToHex(derivation.digest),
      crashMultiplier: derivation.crashMultiplier,
      crashTimeMs: crashTimeMs(derivation.crashMultiplier),
      instantCrash: derivation.instantCrash
    });
  });

  app.post("/api/v1/mock/bet", async (request, reply) => {
    if (config.NODE_ENV === "production") {
      return reply.code(404).send(serializeJson({ error: { code: "NOT_FOUND", message: "Route not found" } }));
    }
    if (config.CHAIN_MODE !== "mock") {
      return reply.code(404).send(serializeJson({ error: { code: "NOT_FOUND", message: "Route not found" } }));
    }
    const body = parseMockBetBody(request.body);
    const amountLamports = typeof body.amountLamports === "string"
      ? BigInt(body.amountLamports)
      : BigInt(body.amountLamports);
    const bet = await engine.placeMockBet({
      ...(body.roundId === undefined ? {} : { roundId: body.roundId }),
      player: body.player,
      amountLamports
    });
    return reply.code(201).send(serializeJson({ bet }));
  });

  app.get("/ws", { websocket: true }, (socket) => {
    hub.add(socket);
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof z.ZodError) {
      return reply.code(400).send(serializeJson({
        error: { code: "VALIDATION_ERROR", message: "Request validation failed" }
      }));
    }
    const candidate = isRecord(error) ? error : undefined;
    const statusCode = error instanceof EngineError
      ? error.code === "ROUND_CLOSED"
        ? 409
        : 400
      : typeof candidate?.statusCode === "number" && candidate.statusCode >= 400
        ? candidate.statusCode
        : 500;
    const message = error instanceof Error ? error.message : "Request failed";
    if (statusCode >= 500) {
      app.log.error({ error: safeError(error), requestId: request.id }, "Request failed");
    }
    const code = error instanceof EngineError
      ? error.code
      : statusCode >= 500
        ? "INTERNAL_ERROR"
        : "REQUEST_FAILED";
    return reply.code(statusCode).send(serializeJson({
      error: { code, message: statusCode >= 500 ? "Internal server error" : message }
    }));
  });

  let closed = false;
  app.addHook("onClose", async () => {
    if (closed) {
      return;
    }
    closed = true;
    await hub.close();
    await engine.close();
    await engineLease?.release();
    rateLimiter.clear();
  });

  try {
    await engine.start();
  } catch (error) {
    await hub.close();
    await engine.close();
    await engineLease?.release();
    await app.close();
    throw error;
  }

  return {
    app: app as unknown as FastifyInstance,
    engine,
    config,
    close: async () => {
      if (!closed) {
        await app.close();
      }
    }
  };
}

function createGateway(
  config: AppConfig,
  clock: Clock,
  logger: LoggerLike
): ChainGateway {
  if (config.CHAIN_MODE === "mock") {
    return new MockGateway({
      now: () => clock.now(),
      houseEdgeBps: config.HOUSE_EDGE_BPS
    });
  }
  return new SolanaGateway({ config, logger });
}

function createPersistence(config: AppConfig): Persistence {
  if (config.CHAIN_MODE === "mock") {
    return new MemoryPersistence();
  }
  return new PostgresPersistence({ connectionString: config.DATABASE_URL });
}

function createReplay(config: AppConfig, logger: LoggerLike): ReplayProtection {
  if (config.CHAIN_MODE === "mock") {
    return new MemoryReplayProtection();
  }
  return new RedisReplayProtection({
    url: config.REDIS_URL,
    logger,
    allowMemoryFallback: false
  });
}

async function createSeedChain(
  config: AppConfig,
  logger: LoggerLike
): Promise<SeedChain> {
  let lastReported = -1;
  const terminalSeed = config.SEED_TERMINAL_PATH === undefined
    ? undefined
    : await readTerminalSeed(config.SEED_TERMINAL_PATH);
  return SeedChain.generate({
    depth: config.SEED_CHAIN_DEPTH,
    ...(terminalSeed === undefined ? {} : { terminalSeed }),
    onProgress: ({ ratio }) => {
      const percent = Math.floor(ratio * 10) * 10;
      if (percent !== lastReported) {
        lastReported = percent;
        logger.info({ progress: ratio }, "Seed chain generation progress");
      }
    }
  });
}

function toLoggerLike(logger: FastifyInstance["log"]): LoggerLike {
  return {
    debug: (payload, message) => logger.debug(payload, message),
    info: (payload, message) => logger.info(payload, message),
    warn: (payload, message) => logger.warn(payload, message),
    error: (payload, message) => logger.error(payload, message)
  };
}

function parseOrigins(value: string): string | string[] | false {
  const origins = value.split(",").map((origin) => origin.trim()).filter(Boolean);
  if (origins.length === 0) {
    return false;
  }
  return origins.length === 1 ? origins[0]! : origins;
}

function sendSerialized(reply: FastifyReply, value: unknown): FastifyReply {
  return reply.type("application/json").send(serializeJson(value));
}

function safeError(error: unknown): { name: string; message: string } {
  if (error instanceof Error) {
    return { name: error.name, message: error.message };
  }
  return { name: "UnknownError", message: "Unknown error" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function requestId(request: FastifyRequest): string | undefined {
  const value = request.headers["x-request-id"];
  return typeof value === "string" && value.length <= 128 ? value : undefined;
}
