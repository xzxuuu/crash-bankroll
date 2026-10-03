import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { z } from "zod";
import { DEFAULT_ENGINE_LEASE_KEY } from "./engine-lease.js";

const moduleDirectory = dirname(fileURLToPath(import.meta.url));

export function loadDotEnv(): void {
  dotenv.config({ path: resolve(moduleDirectory, "../../../.env"), quiet: true });
  dotenv.config({ quiet: true });
}

const emptyToUndefined = (value: unknown): unknown =>
  value === "" ? undefined : value;

const optionalString = z.preprocess(emptyToUndefined, z.string().optional());

const csv = (value: unknown): unknown => {
  if (typeof value !== "string") {
    return value;
  }
  const parts = value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return parts;
};

const csvSchema = z.preprocess(csv, z.array(z.string().url())).default([]);

const environmentSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    API_HOST: z.preprocess(emptyToUndefined, z.string().default("0.0.0.0")),
    API_PORT: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(1).max(65_535).default(8080)
    ),
    WEB_ORIGIN: z.preprocess(emptyToUndefined, z.string().default("http://localhost:3000")),
    REDIS_URL: z.preprocess(emptyToUndefined, z.string().default("redis://localhost:6379")),
    DATABASE_URL: z.preprocess(
      emptyToUndefined,
      z.string().default("postgres://crash:crash@localhost:5432/crash")
    ),
    SOLANA_RPC_URLS: csvSchema.default(["http://127.0.0.1:8899"]),
    SOLANA_RPC_FALLBACK_URLS: csvSchema.default([]),
    SOLANA_WS_URL: optionalString,
    SOLANA_PROGRAM_ID: optionalString,
    SOLANA_HOUSE_POOL: optionalString,
    SOLANA_LP_MINT: optionalString,
    SOLANA_IDL_PATH: z.preprocess(
      emptyToUndefined,
      z.string().default("programs/crash-bankroll/idl/crash_bankroll.json")
    ),
    SOLANA_IDL_JSON: optionalString,
    SOLANA_ACCOUNT_MAP_JSON: optionalString,
    RELAYER_KEYPAIR_PATH: optionalString,
    TICK_SIGNER_KEYPAIR_PATH: optionalString,
    CHAIN_MODE: z.enum(["mock", "anchor"]).default("mock"),
    SEED_CHAIN_DEPTH: z.coerce.number().int().positive().default(10_000_000),
    SEED_TERMINAL_PATH: optionalString,
    COUNTDOWN_MS: z.coerce.number().int().min(0).default(5_000),
    ROUND_TICK_MS: z.coerce.number().int().positive().default(50),
    SETTLEMENT_MS: z.coerce.number().int().min(0).default(2_500),
    BET_WINDOW_MS: z.coerce.number().int().min(0).default(5_000),
    MAX_ROUND_DURATION_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(86_400_000),
    HOUSE_EDGE_BPS: z.coerce.number().int().min(1).max(2_000).default(200),
    CASH_OUT_REQUEST_MAX_AGE_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(30_000),
    CASH_OUT_REQUEST_CLOCK_SKEW_MS: z.coerce
      .number()
      .int()
      .min(0)
      .default(5_000),
    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(240),
    WS_MAX_BUFFERED_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .default(1_000_000),
    ENGINE_LEASE_ENABLED: z
      .enum(["true", "false"])
      .default("true")
      .transform((value) => value === "true"),
    ENGINE_LEASE_KEY: z.coerce.number().int().nonnegative().default(DEFAULT_ENGINE_LEASE_KEY),
    CHAIN_RETRY_ATTEMPTS: z.coerce.number().int().positive().max(10).default(3),
    PRE_CRASH_CASHOUT_DEADLINE_MS: z.coerce.number().int().min(0).default(15_000),
    POST_CRASH_CASHOUT_DEADLINE_MS: z.coerce.number().int().min(0).default(20_000),
    CRASH_DRAIN_MAX_HOLD_MS: z.coerce.number().int().min(0).default(45_000),
    CRASH_DRAIN_RETRY_MS: z.coerce.number().int().min(1).default(2_000),
    CHAIN_BET_POLL_MS: z.coerce.number().int().positive().max(60_000).default(1_000),
    CHAIN_CONFIRM_TIMEOUT_MS: z.coerce.number().int().min(5_000).max(600_000).default(90_000),
    CHAIN_REQUIRE_WS: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
     CHAIN_RETRY_BASE_MS: z.coerce.number().int().min(0).default(100),
     CHAIN_MAX_CONCURRENCY: z.coerce.number().int().positive().max(32).default(4),
     CHAIN_EVENT_BACKFILL_LIMIT: z.coerce.number().int().positive().max(10_000).default(1_000),
    CHAIN_EVENT_BACKFILL_PAGE_SIZE: z.coerce.number().int().positive().max(1_000).default(500),
    CHAIN_EVENT_BACKFILL_MAX_PAGES: z.coerce.number().int().positive().max(40).default(10)
  })
  .superRefine((value, context) => {
    if (value.SOLANA_RPC_URLS.length === 0) {
      context.addIssue({
        code: "custom",
        path: ["SOLANA_RPC_URLS"],
        message: "at least one Solana RPC URL is required"
      });
    }
    if (value.COUNTDOWN_MS + value.SETTLEMENT_MS > value.MAX_ROUND_DURATION_MS) {
      context.addIssue({
        code: "custom",
        path: ["MAX_ROUND_DURATION_MS"],
        message: "round timing exceeds MAX_ROUND_DURATION_MS"
      });
    }
    if (value.CHAIN_EVENT_BACKFILL_PAGE_SIZE > value.CHAIN_EVENT_BACKFILL_LIMIT) {
      context.addIssue({
        code: "custom",
        path: ["CHAIN_EVENT_BACKFILL_PAGE_SIZE"],
        message: "CHAIN_EVENT_BACKFILL_PAGE_SIZE cannot exceed CHAIN_EVENT_BACKFILL_LIMIT"
      });
    }
    if (value.CHAIN_RETRY_ATTEMPTS > 1 && value.CHAIN_RETRY_BASE_MS < 50) {
      context.addIssue({
        code: "custom",
        path: ["CHAIN_RETRY_BASE_MS"],
        message: "CHAIN_RETRY_BASE_MS below 50ms would hammer the RPC provider"
      });
    }
    if (value.CHAIN_MODE === "anchor") {
      if (value.SOLANA_HOUSE_POOL === undefined) {
        context.addIssue({
          code: "custom",
          path: ["SOLANA_HOUSE_POOL"],
          message: "SOLANA_HOUSE_POOL is required in anchor mode"
        });
      }
      if (value.SOLANA_LP_MINT === undefined) {
        context.addIssue({
          code: "custom",
          path: ["SOLANA_LP_MINT"],
          message: "SOLANA_LP_MINT is required in anchor mode"
        });
      }
      if (value.SEED_TERMINAL_PATH === undefined) {
        context.addIssue({
          code: "custom",
          path: ["SEED_TERMINAL_PATH"],
          message: "SEED_TERMINAL_PATH is required in anchor mode"
        });
      }
      // There used to be a check here that an IDL path or JSON was supplied. It could not fire:
      // SOLANA_IDL_PATH carries a default of the committed IDL, so it is never undefined and the
      // condition was unreachable. Verified by removing the default, at which point it appears.
      // Dead protection reads as live protection, and leaving it invited a test that passed for
      // the wrong reason. The default is the guarantee.
      if (value.RELAYER_KEYPAIR_PATH === undefined) {
        context.addIssue({
          code: "custom",
          path: ["RELAYER_KEYPAIR_PATH"],
          message: "RELAYER_KEYPAIR_PATH is required in anchor mode"
        });
      }
    }
  });

export type AppConfig = z.infer<typeof environmentSchema>;

export class ConfigError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export function loadConfig(
  environment: NodeJS.ProcessEnv = process.env
): AppConfig {
  const result = environmentSchema.safeParse(environment);
  if (!result.success) {
    const fields = result.error.issues
      .map((issue) => `${issue.path.join(".") || "environment"}: ${issue.message}`)
      .join("; ");
    throw new ConfigError(`Invalid environment configuration: ${fields}`);
  }
  return result.data;
}

export function rootEnvPath(): string {
  return resolve(moduleDirectory, "../../../.env");
}
