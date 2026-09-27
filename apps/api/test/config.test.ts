import { describe, expect, it } from "vitest";

import { ConfigError, loadConfig } from "../src/config.js";
import {
  DEFAULT_ENGINE_LEASE_KEY,
  EngineLeaseUnavailableError,
  tryAcquireEngineLease
} from "../src/engine-lease.js";

describe("configuration parsing", () => {
  it("treats an empty fallback RPC list as an empty list", () => {
    const config = loadConfig({
      CHAIN_MODE: "mock",
      NODE_ENV: "test",
      SOLANA_RPC_URLS: "http://127.0.0.1:8899",
      SOLANA_RPC_FALLBACK_URLS: ""
    });
    expect(config.SOLANA_RPC_FALLBACK_URLS).toEqual([]);
    expect(config.CHAIN_EVENT_BACKFILL_LIMIT).toBe(1_000);
  });

  it("enables the single-writer engine lease by default in anchor mode", () => {
    const config = loadConfig({
      CHAIN_MODE: "mock",
      NODE_ENV: "test",
      SOLANA_RPC_URLS: "http://127.0.0.1:8899"
    });
    expect(config.ENGINE_LEASE_ENABLED).toBe(true);
    expect(config.ENGINE_LEASE_KEY).toBe(DEFAULT_ENGINE_LEASE_KEY);
    const disabled = loadConfig({
      CHAIN_MODE: "mock",
      NODE_ENV: "test",
      ENGINE_LEASE_ENABLED: "false"
    });
    expect(disabled.ENGINE_LEASE_ENABLED).toBe(false);
    expect(() => loadConfig({
      CHAIN_MODE: "mock",
      NODE_ENV: "test",
      ENGINE_LEASE_ENABLED: "yes"
    })).toThrow(ConfigError);
    expect(() => loadConfig({
      CHAIN_MODE: "mock",
      NODE_ENV: "test",
      ENGINE_LEASE_KEY: "-1"
    })).toThrow(ConfigError);
  });

  it("rejects contradictory backfill and retry settings", () => {
    expect(() => loadConfig({
      CHAIN_MODE: "mock",
      NODE_ENV: "test",
      SOLANA_RPC_URLS: "http://127.0.0.1:8899",
      CHAIN_EVENT_BACKFILL_LIMIT: "100",
      CHAIN_EVENT_BACKFILL_PAGE_SIZE: "500"
    })).toThrow(ConfigError);
    expect(() => loadConfig({
      CHAIN_MODE: "mock",
      NODE_ENV: "test",
      SOLANA_RPC_URLS: "http://127.0.0.1:8899",
      CHAIN_RETRY_ATTEMPTS: "3",
      CHAIN_RETRY_BASE_MS: "1"
    })).toThrow(ConfigError);
    const valid = loadConfig({
      CHAIN_MODE: "mock",
      NODE_ENV: "test",
      SOLANA_RPC_URLS: "http://127.0.0.1:8899",
      CHAIN_EVENT_BACKFILL_LIMIT: "1000",
      CHAIN_EVENT_BACKFILL_PAGE_SIZE: "500",
      CHAIN_EVENT_BACKFILL_MAX_PAGES: "10"
    });
    expect(valid.CHAIN_EVENT_BACKFILL_MAX_PAGES).toBe(10);
  });

  it("rejects an empty primary RPC list", () => {
    expect(() => loadConfig({
      CHAIN_MODE: "mock",
      NODE_ENV: "test",
      SOLANA_RPC_URLS: ""
    })).toThrow(ConfigError);
  });
  it("fails closed when the lease database is unreachable", async () => {
    await expect(
      tryAcquireEngineLease({
        connectionString: "postgres://crash:crash@127.0.0.1:1/crash",
        leaseKey: DEFAULT_ENGINE_LEASE_KEY
      })
    ).rejects.toThrow();
  });

  it("explains how to run without the lease", () => {
    expect(new EngineLeaseUnavailableError().message).toContain("ENGINE_LEASE_ENABLED=false");
  });
});
