import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { buildServer } from "./server.js";

export { buildServer } from "./server.js";
export { CrashEngine, EngineError } from "./engine.js";
export { SeedChain, SeedChainExhaustedError, createSmallSeedChain, readTerminalSeed } from "./seed-chain.js";
export { MockGateway } from "./mock-gateway.js";
export { SolanaGateway } from "./solana-gateway.js";
export { MemoryPersistence } from "./persistence.js";
export { PostgresPersistence } from "./postgres-persistence.js";
export { MemoryReplayProtection } from "./replay.js";
export { RedisReplayProtection } from "./redis.js";
export { loadConfig, ConfigError } from "./config.js";
export { parseClientMessage, verifyCashoutSignature } from "./protocol.js";
export { serializeJson } from "./serialization.js";

export async function main(): Promise<void> {
  const runtime = await buildServer();
  const address = await runtime.app.listen({
    host: runtime.config.API_HOST,
    port: runtime.config.API_PORT
  });
  runtime.app.log.info({ address }, "Crash relayer listening");
  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) {
      return;
    }
    closing = true;
    await runtime.close();
  };
  process.once("SIGINT", () => {
    void shutdown().catch(() => {
      process.exitCode = 1;
    });
  });
  process.once("SIGTERM", () => {
    void shutdown().catch(() => {
      process.exitCode = 1;
    });
  });
}

const entry = process.argv[1];
if (entry !== undefined && resolve(entry) === fileURLToPath(import.meta.url)) {
  void main().catch(() => {
    process.exitCode = 1;
  });
}
