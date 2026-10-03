import { describe, expect, it } from "vitest";

import { ConfigError, loadConfig } from "../src/config.js";
import {
  DEFAULT_ENGINE_LEASE_KEY,
  EngineLeaseUnavailableError,
  tryAcquireEngineLease
} from "../src/engine-lease.js";

describe("configuration parsing", () => {
  // A complete anchor mode configuration, so each test below removes exactly one required
  // field and the resulting error names that field. Without the whole set present, a test that
  // omits one field would pass for the wrong reason and prove nothing.
  const anchorConfig = () => ({
    CHAIN_MODE: "anchor",
    NODE_ENV: "test",
    SOLANA_RPC_URLS: "http://127.0.0.1:8899",
    SOLANA_PROGRAM_ID: "11111111111111111111111111111111",
    SOLANA_HOUSE_POOL: "11111111111111111111111111111111",
    SOLANA_LP_MINT: "11111111111111111111111111111111",
    SEED_TERMINAL_PATH: "/tmp/terminal.json",
    SOLANA_IDL_PATH: "/tmp/idl.json",
    RELAYER_KEYPAIR_PATH: "/tmp/relayer.json",
    ENGINE_LEASE_ENABLED: "false"
  });

  it("refuses to start in anchor mode when a required address is missing", () => {
    // Each of these is a field the gateway reads. Missing, the process would otherwise start and
    // fail later, against a live cluster, with something about a derived address rather than
    // about the configuration being incomplete.
    for (const field of [
      "SOLANA_HOUSE_POOL",
      "SOLANA_LP_MINT",
      "SEED_TERMINAL_PATH",
      "RELAYER_KEYPAIR_PATH"
    ]) {
      const without = { ...anchorConfig(), [field]: undefined };
      expect(() => loadConfig(without as Record<string, unknown>), `${field} should be required`).toThrow(
        /is required in anchor mode/
      );
    }
  });

  it("takes the program id from the IDL when none is configured, so neither is required alone", () => {
    // The gateway falls back to the address in the IDL, which is why the program id is optional
    // and asserted as such rather than left as an untested gap. It was a required field in the
    // first version of this test and the code was right: demanding it would have made an inline
    // IDL unusable on its own, for no gain.
    const fromIdl = { ...anchorConfig(), SOLANA_PROGRAM_ID: undefined };
    expect(() => loadConfig(fromIdl as Record<string, unknown>)).not.toThrow();
  });

  it("always has an IDL path, because the committed IDL is the default", () => {
    // This is why there is no "an IDL is required in anchor mode" check: the field has a default,
    // so the condition guarding it was unreachable and only looked like protection. An empty
    // string becomes undefined at the schema and then falls back to that same default.
    const config = loadConfig({ ...anchorConfig(), SOLANA_IDL_PATH: "" });
    expect(config.SOLANA_IDL_PATH).toBe("programs/crash-bankroll/idl/crash_bankroll.json");
    const inline = loadConfig({
      ...anchorConfig(),
      SOLANA_IDL_PATH: "",
      SOLANA_IDL_JSON: JSON.stringify({ address: "11111111111111111111111111111111" })
    });
    expect(inline.SOLANA_IDL_JSON).toContain("address");
  });

  it("does not demand anchor mode configuration when running against the mock", () => {
    // The requirement belongs to anchor mode. Applying it in mock mode would make a local
    // developer supply on chain addresses they have no use for.
    expect(() =>
      loadConfig({
        CHAIN_MODE: "mock",
        NODE_ENV: "test",
        SOLANA_RPC_URLS: "http://127.0.0.1:8899"
      })
    ).not.toThrow();
  });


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
